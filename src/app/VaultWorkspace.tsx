// 组件库样式最先加载，界面自己的样式全部在它之后生效
import 'animal-island-ui/style';
import { Component, Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Button, Input, NoData } from 'animal-island-ui';
import { AnimatePresence, MotionConfig, motion } from 'motion/react';
import { openPath, openUrl, revealItemInDir } from '@tauri-apps/plugin-opener';
import { readImage as readNativeImage } from '@tauri-apps/plugin-clipboard-manager';
import { getMetadata, readFile, showOpenFilePicker, showSaveFilePicker, writeFile } from '@vnidrop/tauri-plugin-fs';
import dayjs from 'dayjs';
import { FileText, Folder, Leaf, Loader2, PanelLeft, PanelRight, Plus, Search, Settings as SettingsIcon, Trash2, X, AlertTriangle } from 'lucide-react';
import { AppTooltip as Tooltip } from '../components/AppTooltip';
import { AnimatedSelect } from '../components/AnimatedSelect';
import { AppDialog } from '../components/AppDialog';
import { ContextMenuProvider } from '../components/ContextMenu';
import { FileTree, type TreeAction } from '../components/FileTree';
import { QuickRail } from '../components/QuickRail';
import { SearchResults } from '../components/SearchResults';
import { WindowControls } from '../components/WindowControls';
import { commandBus, primaryBinding, type CommandContext, type CommandId } from '../commands/registry';
import type { MarkdownEditorHandle } from '../editor/MarkdownEditor';
import { markStage } from '../lib/boot';
import { flushDocument, flushVaultDocuments, refreshDocumentFromNative, resumeVaultDocuments } from '../lib/documentStore';
import { showNotice } from '../lib/notify';
import { flushMobileExternal, importMobileExternalInto, scheduleMobileExternalFlush } from '../lib/mobileVaults';
import { isMobilePlatform } from '../lib/platform';
import { failureMessage, onSyncChanged, onVaultChange, onVaultError, onVaultScan, vaultApi } from '../lib/vaultApi';
import {
  absolutePath,
  applyVaultEvent,
  collectExpandedIds,
  containsNode,
  emptyUiSession,
  getAncestorIds,
  getNameError,
  getNodeLocation,
  listFolders,
  listNotes,
  resolveAsset,
} from '../lib/workspace';
import { useApp } from './AppContext';
import { clipboardText, copyText, canRunCommonCommand, isCommonCommand, runCommonCommand } from './commonCommands';
import { motionInitial, motionTransition } from './motion';
import type { DocumentTab } from './DocumentTabs';
import { Notifier } from './Notifier';
import { SurfaceDialogs } from './SurfaceDialogs';
import { syncBadge } from './SyncBadge';
import { useVaultActions } from './VaultDialogs';
import { useVaultPresence } from './useVaultPresence';
import { useVaultLifecycle } from './useVaultLifecycle';
import { VaultSwitcher } from './VaultSwitcher';
import type {
  ActiveVault,
  InfoTab,
  NodeLocation,
  NodeOperationResult,
  SearchResult,
  SyncState,
  TrashEntry,
  TreeNode,
  Vault,
  VaultUiSession,
} from '../types';
import '../styles.css';
import '../themes.css';
import './app.css';

interface DialogState {
  type: 'create-note' | 'create-folder' | 'rename' | 'delete' | 'trash' | 'move';
  nodeId?: string;
}

const dialogTitles: Record<DialogState['type'], string> = {
  'create-note': '新建笔记',
  'create-folder': '新建目录',
  rename: '重命名',
  delete: '移入回收站',
  trash: '回收站',
  move: '移动到目录',
};

const LEGACY_HINT_KEY = 'moni-notes.legacyHint.v1';

// 每个窗口只有启动之后的第一次仓库挂载属于启动恢复，只有这一次后台校验记录为启动阶段
let startupScanTaken = false;

function targetParentId(location: NodeLocation | null) {
  if (!location) return null;
  return location.node.kind === 'folder' ? location.node.id : location.parent?.id ?? null;
}

/** 编辑器模块只在这一篇文档第一次显示时加载；加载期间显示文档骨架，不遮挡目录与标签页。 */
function DocumentSkeleton() {
  return (
    <div className="document-skeleton" aria-busy="true" aria-label="正在加载编辑器">
      <div className="document-skeleton-breadcrumb" />
      <div className="document-skeleton-title" />
      <div className="document-skeleton-toolbar" />
      <div className="document-skeleton-line is-long" />
      <div className="document-skeleton-line" />
      <div className="document-skeleton-line is-medium" />
      <div className="document-skeleton-line is-long" />
      <div className="document-skeleton-line is-short" />
    </div>
  );
}

/** 编辑器模块加载或运行失败时只在文档区域报告，目录、标签页与顶栏继续可用。 */
class DocumentBoundary extends Component<{ children: ReactNode; onRetry: () => void }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="document-load-error" role="alert">
        <strong>编辑器无法显示这篇笔记</strong>
        <p>{this.state.error.message}</p>
        <Button type="primary" onClick={this.props.onRetry}>重新加载编辑器</Button>
      </div>
    );
  }
}

/** 为仓库中的全部节点建立位置索引，目录树、标签页与命令目标都从这里查找。 */
function useMediaQuery(query: string) {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const media = window.matchMedia(query);
    const update = () => setMatches(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, [query]);
  return matches;
}

function indexLocations(vault: Vault) {
  const index = new Map<string, NodeLocation>();
  function visit(nodes: TreeNode[], parent: NodeLocation['parent'], path: string[]) {
    for (const node of nodes) {
      const nodePath = [...path, node.name];
      index.set(node.id, { node, parent, path: nodePath });
      if (node.kind === 'folder') visit(node.children, node, nodePath);
    }
  }
  visit(vault.nodes, null, []);
  return index;
}

export default function VaultWorkspace() {
  const { active } = useApp();
  if (!active) throw new Error('工作区必须在一个活动仓库中渲染。');
  // 应用为每次采用的仓库生成新的键，这里的初始快照在挂载期间不会变化
  return <VaultSurface initial={active} />;
}

function VaultSurface({ initial }: { initial: ActiveVault }) {
  const { settings, updateSettings, session, refreshSession, adopt, reactivate, showLauncher, clearLauncherNotice, ready, registerRuntime, openSettings, openMigration, legacyAvailable, motion: motionLevel, motionDisabled } = useApp();
  const vaultId = initial.vault.id;
  const [vault, setVault] = useState<Vault>(initial.vault);
  const [ui, setUi] = useState<VaultUiSession>(() => ({ ...emptyUiSession(), ...initial.ui }));
  const [sync, setSync] = useState<SyncState>(initial.sync);
  const [scanning, setScanning] = useState(false);
  const [scanErrors, setScanErrors] = useState<string[]>(initial.vault.scanErrors);
  const [trash, setTrash] = useState<TrashEntry[] | null>(null);
  const [searchResults, setSearchResults] = useState<SearchResult[]>([]);
  const [searchTotal, setSearchTotal] = useState(0);
  const [searching, setSearching] = useState(false);
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const [dialogName, setDialogName] = useState('');
  const [dialogError, setDialogError] = useState('');
  const [dialogBusy, setDialogBusy] = useState(false);
  const [moveTargetFolderId, setMoveTargetFolderId] = useState('');
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [revealToken, setRevealToken] = useState(0);
  const [legacyHint, setLegacyHint] = useState(() => legacyAvailable && localStorage.getItem(LEGACY_HINT_KEY) !== 'dismissed');
  const rightCompact = useMediaQuery('(max-width: 1180px)');
  const quickCompact = useMediaQuery('(max-width: 960px)');
  const leftDrawer = useMediaQuery('(max-width: 900px)');
  const [rightDrawerOpen, setRightDrawerOpen] = useState(false);
  const [leftDrawerOpen, setLeftDrawerOpen] = useState(false);
  // 每次重试都创建新的延迟加载组件，失败的模块加载不会被缓存
  const [editorRetry, setEditorRetry] = useState(0);
  const DocumentView = useMemo(() => lazy(() => import('../components/WorkspaceDocument').then((module) => ({ default: module.WorkspaceDocument }))), [editorRetry]);
  const editorRef = useRef<MarkdownEditorHandle>(null);
  const vaultRef = useRef(vault);
  vaultRef.current = vault;
  const uiRef = useRef(ui);
  uiRef.current = ui;
  const scrollTopRef = useRef(initial.ui.scrollTop);
  const saveTimer = useRef<number | undefined>(undefined);
  const firstUiEffect = useRef(true);
  const releasedRef = useRef(false);
  const deletingOperations = useRef(new Set<string>());

  const locations = useMemo(() => indexLocations(vault), [vault.nodes]);
  const expandedIds = useMemo(() => new Set(ui.expandedIds), [ui.expandedIds]);
  const openLocation = ui.openDocumentId ? locations.get(ui.openDocumentId) ?? null : null;
  const selectedNote = openLocation?.node.kind === 'note' ? openLocation.node : null;
  const selectedLocation = ui.selectedId ? locations.get(ui.selectedId) ?? null : null;
  // 打开的文档始终出现在标签页中，包括旧版界面会话只记录了打开文档而没有记录标签页的情况
  const tabIds = ui.openDocumentId && !ui.openTabs.includes(ui.openDocumentId) ? [...ui.openTabs, ui.openDocumentId] : ui.openTabs;
  const tabs = useMemo<DocumentTab[]>(() => tabIds.flatMap((id) => {
    const location = locations.get(id);
    return location?.node.kind === 'note' ? [{ id, name: location.node.name, path: location.path }] : [];
  }), [locations, tabIds.join('\u0000')]);

  const saveUiNow = useCallback(async () => {
    window.clearTimeout(saveTimer.current);
    await vaultApi.sessionSaveUi(vaultId, { ...uiRef.current, scrollTop: scrollTopRef.current });
  }, [vaultId]);

  const { peers, detach: detachPresence } = useVaultPresence(vaultId, ui.openDocumentId, releasedRef);
  const { release } = useVaultLifecycle(vaultId, saveUiNow, setSwitching, releasedRef, detachPresence);

  const scheduleUiSave = useCallback(() => {
    window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => {
      void saveUiNow().catch((error: unknown) => showNotice(`界面会话无法保存：${failureMessage(error)}`, 'error'));
    }, 400);
  }, [saveUiNow]);

  useEffect(() => {
    if (firstUiEffect.current) {
      firstUiEffect.current = false;
      return;
    }
    scheduleUiSave();
  }, [ui, scheduleUiSave]);

  useEffect(() => () => window.clearTimeout(saveTimer.current), []);

  useEffect(() => {
    if (!rightCompact) setRightDrawerOpen(false);
    if (!leftDrawer) setLeftDrawerOpen(false);
  }, [rightCompact, leftDrawer]);

  // 标签页与打开的文档跟随目录变化：节点被删除后对应标签页随之关闭
  useEffect(() => {
    const stale = uiRef.current.openTabs.filter((id) => !locations.has(id));
    const openStale = uiRef.current.openDocumentId !== null && !locations.has(uiRef.current.openDocumentId);
    if (!stale.length && !openStale) return;
    setUi((current) => ({
      ...current,
      openTabs: current.openTabs.filter((id) => locations.has(id)),
      openDocumentId: current.openDocumentId && locations.has(current.openDocumentId) ? current.openDocumentId : null,
    }));
  }, [locations]);

  // 仓库类型以最近记录为准：保存团队同步设置后记录会变化
  useEffect(() => {
    const record = session.recentVaults.find((item) => item.id === vaultId);
    if (record && record.type !== vaultRef.current.type) {
      setVault((current) => ({ ...current, type: record.type }));
    }
  }, [session.recentVaults, vaultId]);

  useEffect(() => {
    // 目录来自持久化快照，挂载后即可浏览；全量校验在后台执行
    markStage('directory-browsable', { vaultId, nodes: vault.nodes.length, tabs: ui.openTabs.length });
    if (!ui.openDocumentId) markStage('document-editable', { vaultId, skipped: '没有打开的文档' });
    ready();
    const startupScan = !startupScanTaken;
    startupScanTaken = true;
    // 移动端先同步外部目录，再恢复文档会话与后台校验
    void importMobileExternalInto(vaultId)
      .then(() => {
        resumeVaultDocuments(vaultId);
        return vaultApi.startScan(vaultId, startupScan);
      })
      .catch((error: unknown) => showNotice(`后台扫描无法启动：${failureMessage(error)}`, 'error'));
  }, []);

  const actions = useVaultActions({
    beforeOpen: release,
    onOpened: (opened) => adopt(opened.active),
    onChanged: () => refreshSession(),
    afterReleaseFailed: reactivate,
  });

  useEffect(() => {
    let alive = true;
    let unlistenChange: (() => void) | undefined;
    let unlistenError: (() => void) | undefined;
    let unlistenScan: (() => void) | undefined;
    let unlistenSync: (() => void) | undefined;
    void onVaultChange((event) => {
      // 仓库的资源释放之后不再跟随目录变化，这个界面即将被目标仓库替换
      if (!alive || event.vaultId !== vaultId || releasedRef.current) return;
      setVault((current) => applyVaultEvent(current, event));
      scheduleMobileExternalFlush(vaultId);
      const openId = uiRef.current.openDocumentId;
      for (const change of event.changes) {
        if (change.node?.id === openId && change.node.kind === 'note') {
          void refreshDocumentFromNative(change.node, event.operationId).catch((error: unknown) => showNotice(`正文刷新失败：${failureMessage(error)}`, 'error'));
        }
        if (change.kind === 'remove' && change.nodeId === openId && !deletingOperations.current.has(event.operationId)) {
          setUi((current) => ({ ...current, openDocumentId: null, openTabs: current.openTabs.filter((id) => id !== openId) }));
          showNotice('当前笔记已被外部删除或移动，标签页已经关闭。');
        }
      }
    }).then((unlisten) => {
      if (alive) unlistenChange = unlisten;
      else unlisten();
    });
    void onVaultError((id, message) => {
      if (alive && id === vaultId) showNotice(message, 'error');
    }).then((unlisten) => {
      if (alive) unlistenError = unlisten;
      else unlisten();
    });
    void onVaultScan((event) => {
      if (!alive || event.vaultId !== vaultId) return;
      if (event.state === 'started') {
        setScanning(true);
        return;
      }
      setScanning(false);
      setScanErrors(event.errors);
      performance.mark('moni:background-verified');
    }).then((unlisten) => {
      if (alive) unlistenScan = unlisten;
      else unlisten();
    });
    void onSyncChanged((state) => {
      if (alive && state.vaultId === vaultId) setSync(state);
    }).then((unlisten) => {
      if (alive) unlistenSync = unlisten;
      else unlisten();
    });
    return () => {
      alive = false;
      unlistenChange?.();
      unlistenError?.();
      unlistenScan?.();
      unlistenSync?.();
    };
  }, [vaultId]);

  const query = ui.searchQuery;
  useEffect(() => {
    const keyword = query.trim();
    if (!keyword) {
      setSearchResults([]);
      setSearchTotal(0);
      setSearching(false);
      return;
    }
    let active = true;
    setSearching(true);
    const timer = window.setTimeout(() => {
      // 搜索在 Rust 的全文索引中完成，范围是当前仓库中已经保存的笔记
      vaultApi.search(vaultRef.current.id, keyword)
        .then((result) => {
          if (!active) return;
          setSearchResults(result.hits);
          setSearchTotal(result.total);
          setSearching(false);
        })
        .catch((error: unknown) => {
          if (!active) return;
          setSearchResults([]);
          setSearchTotal(0);
          setSearching(false);
          showNotice(`搜索无法完成：${failureMessage(error)}`, 'error');
        });
    }, 120);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [query, vault.nodes]);

  const selectNode = useCallback((nodeId: string, closeDrawer = true) => {
    const current = vaultRef.current;
    const location = getNodeLocation(current, nodeId);
    if (!location) throw new Error('找不到目标文件。');
    const ancestors = getAncestorIds(current, nodeId);
    setUi((state) => ({
      ...state,
      selectedId: nodeId,
      openDocumentId: location.node.kind === 'note' ? nodeId : null,
      openTabs: location.node.kind === 'note' && !state.openTabs.includes(nodeId) ? [...state.openTabs, nodeId] : state.openTabs,
      expandedIds: [...new Set([...state.expandedIds, ...ancestors])],
    }));
    if (leftDrawer && closeDrawer) setLeftDrawerOpen(false);
  }, [leftDrawer]);

  function activateRow(nodeId: string) {
    setUi((current) => ({ ...current, selectedId: nodeId }));
  }

  function activateTarget(context: CommandContext) {
    if (context.vaultId && context.vaultId !== vaultId) return;
    const nodeId = context.nodeId ?? context.noteId;
    if (nodeId) activateRow(nodeId);
  }

  function openWikiLink(target: string) {
    const note = listNotes(vault.nodes).find((item) => item.name === target);
    if (note) selectNode(note.id);
    else openDialog('create-note', undefined, target);
  }

  function toggleExpanded(id: string) {
    setUi((current) => ({
      ...current,
      expandedIds: current.expandedIds.includes(id) ? current.expandedIds.filter((item) => item !== id) : [...current.expandedIds, id],
    }));
  }

  function openDialog(type: DialogState['type'], nodeId?: string, initialName = '') {
    const node = nodeId ? getNodeLocation(vault, nodeId)?.node : null;
    setDialog({ type, nodeId });
    setDialogName(type === 'rename' && node ? node.name : initialName);
    setDialogError('');
    setMoveTargetFolderId(vault.nodes[0]?.kind === 'folder' ? vault.nodes[0].id : '');
  }

  function openTrash() {
    setTrash(null);
    openDialog('trash');
    void vaultApi.trashList(vaultId)
      .then(setTrash)
      .catch((error: unknown) => showNotice(`回收站无法读取：${failureMessage(error)}`, 'error'));
  }

  function closeTab(noteId: string) {
    const index = tabs.findIndex((tab) => tab.id === noteId);
    const remaining = tabs.filter((tab) => tab.id !== noteId).map((tab) => tab.id);
    setUi((current) => {
      if (current.openDocumentId !== noteId) return { ...current, openTabs: remaining };
      // 关闭当前标签页后切换到右侧的标签页，右侧没有时切换到左侧
      const neighbor = remaining[Math.min(Math.max(index, 0), remaining.length - 1)] ?? null;
      return { ...current, openTabs: remaining, openDocumentId: neighbor };
    });
  }

  function applyResult(result: NodeOperationResult, restoreTrashId?: string) {
    setVault((current) => applyVaultEvent(current, result));
    const trashEntry = result.trashEntry;
    if (trashEntry || restoreTrashId) {
      setTrash((current) => {
        if (!current) return current;
        const next = trashEntry && !current.some((entry) => entry.id === trashEntry.id) ? [...current, trashEntry] : current;
        return restoreTrashId ? next.filter((entry) => entry.id !== restoreTrashId) : next;
      });
    }
  }

  async function copyNode(nodeId: string) {
    const location = getNodeLocation(vault, nodeId);
    if (!location) throw new Error('找不到要复制的内容。');
    if (location.node.kind === 'note') await flushDocument(nodeId);
    if (location.node.kind === 'folder') await flushVaultDocuments(vaultId);
    const result = await vaultApi.duplicateNode(vaultId, nodeId, vault.treeRevision, crypto.randomUUID());
    applyResult(result);
    if (result.selectedId) {
      setUi((current) => ({ ...current, selectedId: result.selectedId, openDocumentId: location.node.kind === 'note' ? result.selectedId : current.openDocumentId }));
    }
    showNotice(`已创建「${location.node.name}」的副本。`);
  }

  async function deleteNode(node: TreeNode) {
    if (node.kind === 'note') await flushDocument(node.id);
    if (node.kind === 'folder') await flushVaultDocuments(vaultId);
    const operationId = crypto.randomUUID();
    deletingOperations.current.add(operationId);
    try {
      applyResult(await vaultApi.deleteNode(vaultId, node.id, vault.treeRevision, operationId));
    } finally {
      deletingOperations.current.delete(operationId);
    }
    setUi((current) => ({
      ...current,
      selectedId: current.selectedId && containsNode(node, current.selectedId) ? null : current.selectedId,
      openDocumentId: current.openDocumentId && containsNode(node, current.openDocumentId) ? null : current.openDocumentId,
    }));
    setDialog(null);
    showNotice(`「${node.name}」已移入回收站。`);
  }

  async function submitDialog() {
    if (!dialog || ['trash', 'delete'].includes(dialog.type)) return;
    const name = dialogName.trim();
    setDialogBusy(true);
    setDialogError('');
    try {
      if (dialog.type === 'move' && dialog.nodeId) {
        applyResult(await vaultApi.moveNode(vaultId, dialog.nodeId, moveTargetFolderId || null, vault.treeRevision, crypto.randomUUID()));
        setDialog(null);
        return;
      }
      const selected = ui.selectedId ? getNodeLocation(vault, ui.selectedId) : null;
      const defaultParent = dialog.type === 'create-note' && settings.files.newNoteLocation === 'root' ? null : targetParentId(selected);
      const parentId = dialog.nodeId ?? defaultParent;
      const parent = parentId ? getNodeLocation(vault, parentId)?.node : null;
      const siblings = parent?.kind === 'folder' ? parent.children : vault.nodes;
      if (dialog.type === 'rename' && dialog.nodeId) {
        const location = getNodeLocation(vault, dialog.nodeId);
        if (!location) throw new Error('找不到要重命名的内容。');
        const error = getNameError(name, siblings, location.node.id);
        if (error) throw new Error(error);
        if (location.node.kind === 'note') await flushVaultDocuments(vaultId);
        applyResult(await vaultApi.renameNode(vaultId, location.node.id, name, vault.treeRevision, crypto.randomUUID(), location.node.kind === 'note' && settings.files.updateLinksOnRename));
        setDialog(null);
        return;
      }
      const error = getNameError(name, siblings);
      if (error) throw new Error(error);
      if (dialog.type === 'create-note') {
        const result = await vaultApi.createNote(vaultId, parentId, name, `# ${name}\n\n开始记录这一刻的想法……\n`, vault.treeRevision, crypto.randomUUID());
        applyResult(result);
        const createdId = result.selectedId;
        if (createdId) {
          setUi((current) => ({ ...current, selectedId: createdId, openDocumentId: createdId, openTabs: current.openTabs.includes(createdId) ? current.openTabs : [...current.openTabs, createdId] }));
        }
      } else if (dialog.type === 'create-folder') {
        const result = await vaultApi.createFolder(vaultId, parentId, name, vault.treeRevision, crypto.randomUUID());
        applyResult(result);
        const createdId = result.selectedId;
        if (createdId) setUi((current) => ({ ...current, selectedId: createdId, expandedIds: [...new Set([...current.expandedIds, createdId])] }));
      }
      setDialog(null);
    } catch (error) {
      setDialogError(failureMessage(error));
    } finally {
      setDialogBusy(false);
    }
  }

  async function restoreTrash(entryId: string) {
    const entry = trash?.find((item) => item.id === entryId);
    if (!entry) throw new Error('找不到要恢复的内容。');
    const result = await vaultApi.restoreTrash(vaultId, entryId, null, vault.treeRevision, crypto.randomUUID());
    applyResult(result, entryId);
    if (entry.node.kind === 'note') setUi((current) => ({ ...current, selectedId: entry.node.id }));
    showNotice(`已恢复「${entry.node.name}」。`);
  }

  function revealInTree(noteId: string) {
    setUi((current) => ({ ...current, sidebarVisible: leftDrawer ? current.sidebarVisible : true, searchQuery: '', view: 'tree' }));
    if (leftDrawer) setLeftDrawerOpen(true);
    selectNode(noteId, false);
    setRevealToken((value) => value + 1);
  }

  function targetLocation(context: CommandContext) {
    if (context.vaultId && context.vaultId !== vaultId) return null;
    const nodeId = context.nodeId ?? context.noteId ?? ui.selectedId;
    return nodeId ? getNodeLocation(vault, nodeId) : null;
  }

  const recordOf = (vaultIdValue: string | undefined) => (vaultIdValue ? session.recentVaults.find((record) => record.id === vaultIdValue) ?? null : null);

  async function returnToLauncher() {
    try {
      await release();
      await flushMobileExternal(vaultId);
      await vaultApi.closeVault(vaultId);
    } catch (error) {
      if (releasedRef.current) await reactivate();
      throw error;
    }
    // 启动时的恢复失败提示只针对那一次启动，用户主动返回启动器之后不再显示
    clearLauncherNotice();
    showLauncher();
  }

  async function importAssetData(originalName: string, bytes: Uint8Array, baseTreeRevision?: number) {
    const note = selectedNote;
    if (!note) throw new Error('请先打开一篇笔记。');
    await flushDocument(note.id);
    const result = await vaultApi.importAsset(vaultId, note.id, originalName, Array.from(bytes), baseTreeRevision ?? vault.treeRevision, crypto.randomUUID());
    applyResult(result);
    const asset = result.changes.find((change) => change.node?.id === result.selectedId)?.node;
    if (!asset) throw new Error('附件已经提交，但界面未收到附件节点。');
    editorRef.current?.replaceSelection(`![${originalName}](${note.name}.assets/${asset.name})`);
    showNotice(`附件「${asset.name}」已保存到仓库。`);
    return result.treeRevision;
  }

  async function openAsset(asset: TreeNode) {
    const source = absolutePath(vault, asset);
    if (!isMobilePlatform()) {
      await openPath(source);
      return;
    }
    const target = await showSaveFilePicker(asset.name, asset.kind === 'asset' ? asset.mediaType : null);
    if (target) await writeFile(target, await readFile(source));
  }

  async function pasteFiles(files: File[]) {
    try {
      let treeRevision = vault.treeRevision;
      for (const file of files) {
        treeRevision = await importAssetData(file.name, new Uint8Array(await file.arrayBuffer()), treeRevision);
      }
    } catch (error) {
      showNotice(failureMessage(error), 'error');
    }
  }

  async function pasteClipboardImage() {
    if (isMobilePlatform()) {
      const files = await showOpenFilePicker({ multiple: true, mimeTypes: ['image/*'] });
      for (const file of files) {
        if (typeof file === 'string') throw new Error('移动端图片选择器必须返回 URI。');
        const metadata = await getMetadata(file);
        if (!('type' in metadata) || metadata.type !== 'File') throw new Error('图片选择器返回了目录。');
        await importAssetData(metadata.name, new Uint8Array(await readFile(file)));
      }
      return;
    }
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

  const handlers = {
    async execute(id: CommandId, context: CommandContext): Promise<void> {
      if (isCommonCommand(id)) return runCommonCommand(id, context);
      const record = recordOf(context.vaultId);
      const foreign = record && record.id !== vaultId ? record : null;
      switch (id) {
        case 'workspace.switchVault':
        case 'vault.switcher':
          setSwitcherOpen(true);
          return;
        case 'workspace.openVault':
          setSwitcherOpen(false);
          return actions.openLocal();
        case 'workspace.openNewWindow':
          return actions.openInNewWindow(context.vaultId ?? null);
        case 'vault.create':
          setSwitcherOpen(false);
          return actions.openCreate();
        case 'vault.open':
          if (!record) throw new Error('最近列表中没有这个仓库。');
          setSwitcherOpen(false);
          return actions.openRecord(record);
        case 'vault.copy':
          if (!foreign) throw new Error('请选择要复制的其他仓库。');
          setSwitcherOpen(false);
          actions.requestCopy(foreign);
          return;
        case 'vault.relocate':
          if (!record) throw new Error('最近列表中没有这个仓库。');
          return actions.relocate(record);
        case 'vault.removeRecent':
          if (!record) throw new Error('最近列表中没有这个仓库。');
          return actions.removeRecent(record);
        case 'vault.reveal':
          if (foreign) await revealItemInDir(foreign.rootPath);
          else await revealItemInDir(vault.rootPath);
          return;
        case 'vault.rescan': {
          setSwitcherOpen(false);
          const scanned = await vaultApi.rescanVault(vaultId);
          setVault(scanned);
          setScanErrors(scanned.scanErrors);
          showNotice(`已重新扫描「${scanned.name}」。`);
          return;
        }
        case 'vault.settings':
          openSettings('sync');
          return;
        case 'vault.close':
          setSwitcherOpen(false);
          return returnToLauncher();
        case 'search.focus':
          return focusSearch();
        case 'sidebar.files.toggle':
          toggleLeftPanel();
          return;
        case 'tab.close':
          if (ui.openDocumentId) closeTab(ui.openDocumentId);
          return;
        case 'note.save':
          if (ui.openDocumentId) await flushDocument(ui.openDocumentId);
          return;
        case 'note.create':
        case 'folder.create': {
          const location = targetLocation(context);
          const parentId = location?.node.kind === 'folder' ? location.node.id : location?.parent?.id ?? undefined;
          openDialog(id === 'note.create' ? 'create-note' : 'create-folder', parentId);
          return;
        }
        default:
          break;
      }
      if (id.startsWith('editor.')) {
        const editor = editorRef.current;
        if (!editor) throw new Error('编辑器尚未准备好。');
        if (id === 'editor.undo') return editor.undo();
        if (id === 'editor.redo') return editor.redo();
        if (id === 'editor.bold') return editor.execute('bold');
        if (id === 'editor.italic') return editor.execute('italic');
        if (id === 'editor.link') return editor.execute('link');
        if (id === 'editor.copy') return copyText(editor.selectedText());
        if (id === 'editor.cut') {
          await copyText(editor.selectedText());
          return editor.deleteSelection();
        }
        if (id === 'editor.paste') {
          const text = await clipboardText();
          if (text) return editor.replaceSelection(text);
          return pasteClipboardImage();
        }
        if (id === 'editor.selectAll') return editor.selectAll();
      }
      if (id === 'outline.jump') {
        if (context.position !== undefined) editorRef.current?.reveal(context.position);
        return;
      }
      if (id === 'outline.copyText') return copyText(context.text ?? '');
      if (id === 'outline.copyLink') return copyText(`[[${selectedNote?.name}#${context.text ?? ''}]]`);
      if (id === 'link.copyTarget') return copyText(context.linkTarget ?? '');
      if (id === 'link.copyMarkdown') return copyText(context.markdown ?? `[${context.text ?? context.linkTarget}](${context.linkTarget})`);
      if (id === 'link.open') {
        if (context.linkKind === 'wiki') return openWikiLink(context.linkTarget ?? '');
        if (context.linkKind === 'asset') {
          const asset = selectedNote ? resolveAsset(vault, selectedNote, context.linkTarget ?? '') : null;
          if (!asset) throw new Error('附件目标不存在。');
          return openAsset(asset);
        }
        await openUrl(context.linkTarget ?? '');
        return;
      }
      if (id === 'link.reveal') {
        let targetId = context.noteId;
        if (context.linkKind === 'asset' && selectedNote) targetId = resolveAsset(vault, selectedNote, context.linkTarget ?? '')?.id;
        else if (!targetId && context.linkTarget) targetId = listNotes(vault.nodes).find((note) => note.name === context.linkTarget)?.id;
        if (targetId) return revealInTree(targetId);
        throw new Error('链接目标不存在或当前不可见。');
      }
      const location = targetLocation(context);
      if (id === 'node.open' && location) {
        if (location.node.kind === 'asset') return openAsset(location.node);
        return selectNode(location.node.id);
      }
      if (id === 'node.rename' && location) return openDialog('rename', location.node.id);
      if (id === 'node.duplicate' && location) return copyNode(location.node.id);
      if (id === 'node.move' && location) {
        if (context.targetFolderId !== undefined) {
          if (location.node.kind === 'folder' && context.targetFolderId && (location.node.id === context.targetFolderId || containsNode(location.node, context.targetFolderId))) {
            throw new Error('目录不能移动到自身或自己的子目录中。');
          }
          applyResult(await vaultApi.moveNode(vaultId, location.node.id, context.targetFolderId, vault.treeRevision, crypto.randomUUID()));
          return;
        }
        return openDialog('move', location.node.id);
      }
      if (id === 'node.delete' && location) {
        if (settings.files.confirmDelete) return openDialog('delete', location.node.id);
        return deleteNode(location.node);
      }
      if (id === 'node.reveal' && location) return revealItemInDir(absolutePath(vault, location.node));
      if (id === 'node.copyPath' && location) return copyText(absolutePath(vault, location.node));
      if (id === 'tree.expandAll' || id === 'tree.collapseAll') {
        setUi((current) => ({ ...current, expandedIds: collectExpandedIds(vault.nodes, id === 'tree.expandAll') }));
        return;
      }
      if (id === 'tree.open') {
        const current = ui.selectedId ? getNodeLocation(vault, ui.selectedId) : null;
        if (!current) throw new Error('当前目录目标不存在。');
        if (current.node.kind === 'folder') return toggleExpanded(current.node.id);
        if (current.node.kind === 'asset') return openAsset(current.node);
        return selectNode(current.node.id);
      }
      throw new Error(`命令缺少可执行目标：${id}`);
    },
    canExecute(id: CommandId, context: CommandContext): boolean {
      if ((id === 'workspace.openNewWindow' || id === 'vault.reveal' || id === 'node.reveal') && isMobilePlatform()) return false;
      if (isCommonCommand(id)) return canRunCommonCommand(id, context);
      const record = recordOf(context.vaultId);
      const available = record?.availability === 'available';
      if (['workspace.switchVault', 'vault.switcher', 'workspace.openVault', 'vault.create', 'vault.close', 'sidebar.files.toggle', 'search.focus', 'tree.expandAll', 'tree.collapseAll', 'vault.settings', 'vault.rescan'].includes(id)) return !switching;
      if (id === 'workspace.openNewWindow') return !context.vaultId || available;
      if (id === 'vault.open') return available && !switching;
      if (id === 'vault.copy') return Boolean(record && record.id !== vaultId && available);
      if (id === 'vault.relocate') return record?.availability === 'missing' && !switching;
      if (id === 'vault.removeRecent') return record ? !Object.values(session.windowVaults).includes(record.id) : false;
      if (id === 'vault.reveal') return !context.vaultId || context.vaultId === vaultId || available;
      if (id === 'tab.close' || id === 'note.save') return Boolean(ui.openDocumentId);
      if (id === 'note.create' || id === 'folder.create') return true;
      if (id.startsWith('editor.')) {
        const editor = editorRef.current;
        if (!editor) return false;
        if (id === 'editor.undo') return editor.canUndo();
        if (id === 'editor.redo') return editor.canRedo();
        if (id === 'editor.cut' || id === 'editor.copy') return editor.hasSelection();
        return true;
      }
      if (id === 'outline.jump') return context.position !== undefined && Boolean(editorRef.current);
      if (id === 'outline.copyText') return Boolean(context.text);
      if (id === 'outline.copyLink') return Boolean(context.text && selectedNote);
      if (id === 'link.open' || id === 'link.copyTarget') return Boolean(context.linkTarget);
      if (id === 'link.copyMarkdown') return Boolean(context.markdown || context.linkTarget);
      if (id === 'link.reveal') return Boolean(context.noteId || context.linkTarget);
      if (id === 'tree.open') return Boolean(ui.selectedId);
      const location = targetLocation(context);
      return ['node.open', 'node.rename', 'node.duplicate', 'node.delete', 'node.move', 'node.copyPath', 'node.reveal'].includes(id) && Boolean(location);
    },
    isVisible(id: CommandId, context: CommandContext): boolean {
      if ((id === 'workspace.openNewWindow' || id === 'vault.reveal' || id === 'node.reveal') && isMobilePlatform()) return false;
      const record = recordOf(context.vaultId);
      if (id === 'vault.copy') return Boolean(record && record.id !== vaultId && record.availability === 'available');
      if (id === 'vault.relocate') return record?.availability === 'missing';
      if (id === 'vault.removeRecent') return record ? !Object.values(session.windowVaults).includes(record.id) : false;
      if (id === 'vault.open' || id === 'vault.reveal') return context.vaultId === vaultId || record?.availability === 'available';
      if (id === 'workspace.openNewWindow') return !context.vaultId || record?.availability === 'available';
      if (id === 'link.reveal') return Boolean(context.noteId || context.linkKind === 'wiki');
      return true;
    },
    activateTarget,
  };
  // 命令运行环境只登记一次，执行时总是使用最新一次渲染的状态
  const latest = useRef(handlers);
  latest.current = handlers;

  useEffect(() => {
    registerRuntime({
      execute: (id, context) => latest.current.execute(id, context),
      canExecute: (id, context) => latest.current.canExecute(id, context),
      isVisible: (id, context) => latest.current.isVisible(id, context),
      activateTarget: (context) => latest.current.activateTarget(context),
    });
    return () => registerRuntime(null);
  }, [registerRuntime]);

  function handleTreeAction(action: TreeAction, nodeId?: string) {
    const command = action === 'new-note' ? 'note.create' : action === 'new-folder' ? 'folder.create' : action === 'copy' ? 'node.duplicate' : action === 'delete' ? 'node.delete' : 'node.rename';
    void commandBus.execute(command, { scope: 'tree', vaultId, nodeId });
  }

  function toggleLeftPanel() {
    if (leftDrawer) {
      setLeftDrawerOpen((current) => !current);
      return;
    }
    setUi((current) => ({ ...current, sidebarVisible: !current.sidebarVisible }));
  }

  function toggleRightPanel() {
    if (rightCompact) {
      setRightDrawerOpen((current) => !current);
      return;
    }
    updateSettings((current) => ({ ...current, appearance: { ...current.appearance, showRightPanel: !current.appearance.showRightPanel } }));
  }

  function focusSearch() {
    if (leftDrawer) setLeftDrawerOpen(true);
    else setUi((current) => ({ ...current, sidebarVisible: true }));
    requestAnimationFrame(() => document.getElementById(leftDrawer ? 'mobile-note-search' : 'global-note-search')?.focus());
  }

  const syncInfo = syncBadge(sync);
  const leftVisible = leftDrawer ? leftDrawerOpen : ui.sidebarVisible;
  const rightPanelVisible = rightCompact ? rightDrawerOpen : settings.appearance.showRightPanel;
  const quickRailVisible = settings.appearance.showQuickRail && !quickCompact;
  const searchingView = ui.view === 'search' && query.trim().length > 0;
  const moveSource = dialog?.type === 'move' && dialog.nodeId ? getNodeLocation(vault, dialog.nodeId)?.node : null;
  const moveOptions = dialog?.type === 'move' ? [
    { key: '', label: '仓库根目录' },
    ...listFolders(vault.nodes)
      .filter((folder) => folder.id !== moveSource?.id && !(moveSource?.kind === 'folder' && folder.path.startsWith(`${moveSource.path}/`)))
      .map((folder) => ({ key: folder.id, label: folder.path })),
  ] : [];

  return (
    <ContextMenuProvider settings={settings}>
      <Notifier />
      <SurfaceDialogs vault={vault} />
      {actions.dialogs(session)}
      <MotionConfig reducedMotion={motionLevel} transition={motionTransition(motionDisabled, { duration: 0.25, ease: [0.4, 0, 0.2, 1] })}>
        <div className={`app-shell${switching ? ' is-switching' : ''}`}>
          <header className="topbar native-titlebar" data-tauri-drag-region="">
            <div className="topbar-leading">
              <Tooltip title={leftVisible ? '隐藏文件面板' : '显示文件面板'} placement="bottom">
                <Button
                  type="text"
                  className="topbar-icon-button"
                  icon={<PanelLeft size={20} />}
                  aria-label="显示或隐藏文件面板"
                  aria-pressed={leftVisible}
                  onClick={toggleLeftPanel}
                />
              </Tooltip>
              <VaultSwitcher
                open={switcherOpen}
                onOpenChange={setSwitcherOpen}
                switching={switching}
                onSwitch={(record) => {
                  setSwitcherOpen(false);
                  return actions.openRecord(record);
                }}
                onNewWindow={actions.openInNewWindow}
                onCreate={actions.openCreate}
                onOpenLocal={actions.openLocal}
                onManage={actions.openManage}
                onRelocate={actions.relocate}
              />
            </div>
            <div className="global-search">
              <Input
                id="global-note-search"
                value={query}
                onChange={(event) => {
                  const value = event.target.value;
                  setUi((current) => ({ ...current, searchQuery: value, view: value.trim() ? 'search' : 'tree' }));
                }}
                onClear={() => setUi((current) => ({ ...current, searchQuery: '', view: 'tree' }))}
                prefix={<Search size={16} />}
                placeholder="搜索当前仓库的笔记、路径与正文"
                allowClear
                aria-label="搜索当前仓库的笔记"
              />
            </div>
            <div className="topbar-actions">
              <Tooltip title="搜索当前仓库" placement="bottom"><Button type="text" size="small" className="mobile-search-button" icon={<Search size={20} />} aria-label="搜索当前仓库" onClick={focusSearch} /></Tooltip>
              <Tooltip title={`${syncInfo.label}，打开同步设置`} placement="bottom">
                <button type="button" className={`sync-chip is-${syncInfo.tone}`} onClick={() => openSettings('sync')}>
                  <span className="sync-chip-dot" />
                  <span className="sync-chip-text">{syncInfo.label}</span>
                </button>
              </Tooltip>
              <Tooltip title={`设置 ${primaryBinding(settings, 'settings.open')}`} placement="bottom"><Button type="text" size="small" icon={<SettingsIcon size={20} />} aria-label="设置" onClick={() => openSettings()} /></Tooltip>
              <Tooltip title={rightPanelVisible ? '收起笔记信息' : '显示笔记信息'} placement="bottom"><Button type="text" size="small" icon={<PanelRight size={20} />} aria-label="切换笔记信息栏" aria-pressed={rightPanelVisible} onClick={toggleRightPanel} /></Tooltip>
            </div>
            <WindowControls />
          </header>
          <div className={`workspace-layout${leftVisible ? '' : ' sidebar-hidden'}`}>
            {leftDrawer && leftVisible ? <button type="button" className="sidebar-drawer-backdrop" aria-label="关闭文件面板" onClick={() => setLeftDrawerOpen(false)} /> : null}
            {quickRailVisible ? <QuickRail onFiles={() => {
              if (leftDrawer) setLeftDrawerOpen(true);
              else setUi((current) => ({ ...current, sidebarVisible: true, searchQuery: '', view: 'tree' }));
            }} onSearch={focusSearch} onTrash={openTrash} onSettings={() => openSettings()} /> : null}
            <AnimatePresence initial={false}>
              {leftVisible ? (
                <motion.div key="file-panel" className="left-sidebar-frame" initial={motionInitial(motionDisabled, { width: 0, marginRight: 0 })} animate={{ width: 280, marginRight: 14 }} exit={{ width: 0, marginRight: 0 }} transition={motionTransition(motionDisabled, { type: 'spring', duration: 0.42, bounce: 0.22 })}>
                  <motion.aside className="workspace-sidebar" data-slot="panel" data-panel="sidebar" initial={motionInitial(motionDisabled, { x: -18 })} animate={{ x: 0 }} exit={{ x: -12 }}>
                    <div className="mobile-sidebar-search">
                      <Input
                        id="mobile-note-search"
                        value={query}
                        onChange={(event) => {
                          const value = event.target.value;
                          setUi((current) => ({ ...current, searchQuery: value, view: value.trim() ? 'search' : 'tree' }));
                        }}
                        onClear={() => setUi((current) => ({ ...current, searchQuery: '', view: 'tree' }))}
                        prefix={<Search size={16} />}
                        placeholder="搜索笔记、路径与正文"
                        allowClear
                        aria-label="搜索当前仓库的笔记"
                      />
                    </div>
                    {searchingView ? (
                      <SearchResults vaultId={vaultId} query={query.trim()} results={searchResults} total={searchTotal} searching={searching} onSelect={selectNode} />
                    ) : (
                      <FileTree
                        vault={vault}
                        expandedIds={expandedIds}
                        selectedId={ui.selectedId}
                        sortMode={ui.sortMode}
                        autoReveal={ui.autoReveal}
                        showAllFiles={settings.files.showAllFiles}
                        compact={settings.appearance.density === 'compact'}
                        scrollTop={ui.scrollTop}
                        revealToken={revealToken}
                        onScrollTopChange={(top) => {
                          scrollTopRef.current = top;
                          scheduleUiSave();
                        }}
                        onSortModeChange={(sortMode) => setUi((current) => ({ ...current, sortMode }))}
                        onToggleAutoReveal={() => {
                          const enabled = !ui.autoReveal;
                          setUi((current) => ({ ...current, autoReveal: enabled }));
                          if (enabled) setRevealToken((value) => value + 1);
                        }}
                        onExpandAll={() => setUi((current) => ({ ...current, expandedIds: collectExpandedIds(vault.nodes, true) }))}
                        onCollapseAll={() => setUi((current) => ({ ...current, expandedIds: collectExpandedIds(vault.nodes, false) }))}
                        onToggle={toggleExpanded}
                        onActivate={activateRow}
                        onSelect={selectNode}
                        onAction={handleTreeAction}
                        onMove={(nodeId, targetFolderId) => void commandBus.execute('node.move', { scope: 'tree', vaultId, nodeId, targetFolderId })}
                        onError={(message) => showNotice(message, 'error')}
                      />
                    )}
                    {legacyHint ? (
                      <div className="sidebar-notice">
                        <span>检测到浏览器原型留下的笔记，可以迁移到本地仓库。</span>
                        <Button type="text" size="small" onClick={() => {
                          setLegacyHint(false);
                          openMigration();
                        }}>迁移</Button>
                        <Button type="text" size="small" icon={<X size={14} />} aria-label="关闭迁移提示" onClick={() => {
                          localStorage.setItem(LEGACY_HINT_KEY, 'dismissed');
                          setLegacyHint(false);
                        }} />
                      </div>
                    ) : null}
                    {(scanning || scanErrors.length > 0) ? (
                      <div className={`sidebar-scan${scanErrors.length ? ' has-errors' : ''}`} role="status">
                        {scanning ? <span>正在校验目录…</span> : <span>目录校验发现 {scanErrors.length} 个问题</span>}
                        {scanErrors.length ? <Tooltip title={scanErrors.join('\n')}><Button type="text" size="small" icon={<AlertTriangle size={14} />} aria-label="查看目录校验问题" onClick={() => showNotice(scanErrors[0], 'error')} /></Tooltip> : null}
                      </div>
                    ) : null}
                  </motion.aside>
                </motion.div>
              ) : null}
            </AnimatePresence>
            <div className="document-column">
              <div className="document-stage" inert={switching}>
                <AnimatePresence mode="wait" initial={false}>
                  {selectedNote && openLocation ? (
                    <motion.div className="document-transition" key={selectedNote.id} initial={motionInitial(motionDisabled, { opacity: 0, y: 10, scale: 0.99 })} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: -4, transition: motionTransition(motionDisabled, { duration: 0.12 }) }} transition={motionTransition(motionDisabled, { duration: 0.24, ease: [0.16, 1, 0.3, 1] })}>
                      <DocumentBoundary key={editorRetry} onRetry={() => setEditorRetry((value) => value + 1)}>
                        <Suspense fallback={<DocumentSkeleton />}>
                          <DocumentView
                            note={selectedNote}
                            vault={vault}
                            path={openLocation.path}
                            settings={settings}
                            rightPanelVisible={rightPanelVisible}
                            rightDrawer={rightCompact}
                            tabs={tabs}
                            peers={peers}
                            infoTab={ui.infoTab}
                            onInfoTabChange={(tab: InfoTab) => setUi((current) => ({ ...current, infoTab: tab }))}
                            onSelectTab={selectNode}
                            onCloseTab={closeTab}
                            onWikiLink={openWikiLink}
                            onOpenNote={selectNode}
                            onToggleRightPanel={toggleRightPanel}
                            onReady={() => markStage('document-editable', { vaultId, documentId: selectedNote.id })}
                            editorRef={editorRef}
                            onPasteFiles={pasteFiles}
                            onImportImages={async () => {
                              try {
                                await pasteClipboardImage();
                              } catch (error) {
                                showNotice(failureMessage(error), 'error');
                              }
                            }}
                          />
                        </Suspense>
                      </DocumentBoundary>
                    </motion.div>
                  ) : selectedLocation?.node.kind === 'asset' ? (
                    <motion.div className="document-transition workspace-content" key={selectedLocation.node.id} initial={motionInitial(motionDisabled, { opacity: 0, y: 10, scale: 0.99 })} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: -4 }} transition={motionTransition(motionDisabled, { duration: 0.24, ease: [0.16, 1, 0.3, 1] })}>
                      <NoData icon={<FileText size={46} />} title={selectedLocation.node.name} description={`${selectedLocation.node.mediaType} · ${selectedLocation.node.size} 字节`} />
                    </motion.div>
                  ) : (
                    <motion.div className="document-transition workspace-content" key="empty" initial={motionInitial(motionDisabled, { opacity: 0, y: 10, scale: 0.99 })} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: -4 }} transition={motionTransition(motionDisabled, { duration: 0.24, ease: [0.16, 1, 0.3, 1] })}>
                      <NoData
                        icon={<Leaf size={48} />}
                        title={`${vault.name}正在等待新想法`}
                        description="新建一篇 Markdown 笔记，直接开始记录。"
                        extra={<Button type="primary" icon={<Plus size={18} />} onClick={() => openDialog('create-note')}>新建笔记</Button>}
                      />
                    </motion.div>
                  )}
                </AnimatePresence>
              </div>
              {switching ? (
                <div className="switch-overlay" role="status">
                  <span className="switch-spinner" />
                  <span>正在切换仓库，先保存当前内容…</span>
                </div>
              ) : null}
            </div>
          </div>
        </div>
      </MotionConfig>
      <AppDialog
        open={dialog !== null}
        title={dialog ? dialogTitles[dialog.type] : ''}
        onClose={() => {
          if (!dialogBusy) setDialog(null);
        }}
        footer={dialog?.type === 'trash' ? <Button onClick={() => setDialog(null)}>关闭</Button> : (
          <>
            <Button disabled={dialogBusy} onClick={() => setDialog(null)}>取消</Button>
            <Button type="primary" danger={dialog?.type === 'delete'} disabled={dialogBusy} aria-busy={dialogBusy} icon={dialogBusy ? <Loader2 size={18} className="moni-spinner" aria-hidden /> : undefined} onClick={() => {
              if (dialog?.type === 'delete') {
                const location = dialog.nodeId ? getNodeLocation(vault, dialog.nodeId) : null;
                if (!location) return;
                setDialogBusy(true);
                void deleteNode(location.node)
                  .catch((error: unknown) => setDialogError(failureMessage(error)))
                  .finally(() => setDialogBusy(false));
              } else void submitDialog();
            }}>
              {dialog?.type === 'delete' ? '移入回收站' : '确定'}
            </Button>
          </>
        )}
      >
        {dialog?.type === 'trash' ? (
          <div className="trash-list">
            {trash === null ? (
              <NoData size="small" variant="simple" icon={<Trash2 size={32} />} title="正在读取回收站" />
            ) : trash.length === 0 ? (
              <NoData size="small" variant="simple" icon={<Trash2 size={32} />} title="回收站是空的" description="删除的文件和目录会保留在这里。" />
            ) : trash.map((entry) => (
              <div className="trash-entry" key={entry.id}>
                <span className="trash-entry-icon">{entry.node.kind === 'folder' ? <Folder size={18} /> : <FileText size={18} />}</span>
                <div><strong>{entry.node.name}</strong><span>{entry.originalPath} · {dayjs(entry.deletedAt).format('MM-DD HH:mm')}</span></div>
                <Button size="small" onClick={() => void restoreTrash(entry.id).catch((error: unknown) => setDialogError(failureMessage(error)))}>恢复</Button>
              </div>
            ))}
            {dialogError ? <div className="dialog-error" role="alert">{dialogError}</div> : null}
          </div>
        ) : dialog?.type === 'delete' ? (
          <><p className="dialog-description">原路径和删除时间会被记录，内容可以从回收站恢复。</p>{dialogError ? <div className="dialog-error" role="alert">{dialogError}</div> : null}</>
        ) : dialog?.type === 'move' ? (
          <div className="dialog-form">
            <label>目标目录</label>
            <AnimatedSelect value={moveTargetFolderId} onChange={setMoveTargetFolderId} options={moveOptions} aria-label="目标目录" />
            {dialogError ? <div className="dialog-error" role="alert">{dialogError}</div> : null}
          </div>
        ) : dialog ? (
          <div className="dialog-form">
            <label>{dialog.type === 'create-folder' ? '目录名称' : '笔记名称'}</label>
            <Input autoFocus value={dialogName} onChange={(event) => { setDialogName(event.target.value); setDialogError(''); }} onKeyDown={(event) => { if (event.key === 'Enter' && !dialogBusy) void submitDialog(); }} placeholder={dialog.type === 'create-folder' ? '例如：旅行计划' : '例如：今日灵感'} status={dialogError ? 'error' : undefined} aria-label={dialog.type === 'create-folder' ? '目录名称' : '笔记名称'} />
            {dialogError ? <div className="dialog-error" role="alert">{dialogError}</div> : null}
          </div>
        ) : null}
      </AppDialog>
    </ContextMenuProvider>
  );
}
