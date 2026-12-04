import { useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { Button, Scrollbar, Tooltip } from 'animal-island-ui';
import {
  ArrowUpDown,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsDown,
  ChevronsUp,
  Copy,
  Crosshair,
  File,
  FilePlus,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  Leaf,
  MoreHorizontal,
  Pencil,
  Trash2,
  Users,
} from 'lucide-react';
import { listNotes } from '../lib/workspace';
import type { TreeNode, Vault, VaultType } from '../types';

export type TreeAction = 'new-note' | 'new-folder' | 'rename' | 'copy' | 'delete';
export type TreeSortMode = 'manual' | 'name-asc' | 'name-desc' | 'modified' | 'created';

interface FileTreeProps {
  vaults: Vault[];
  activeVaultId: string;
  expandedIds: Set<string>;
  selectedId: string | null;
  sortMode: TreeSortMode;
  autoReveal: boolean;
  showAllFiles: boolean;
  compact: boolean;
  onSortModeChange: (mode: TreeSortMode) => void;
  onToggleAutoReveal: () => void;
  onExpandAll: () => void;
  onCollapseAll: () => void;
  onToggle: (id: string) => void;
  onSelect: (vaultId: string, nodeId: string) => void;
  onAction: (action: TreeAction, vaultId: string, nodeId?: string) => void;
  onMove: (vaultId: string, nodeId: string, targetFolderId: string | null) => void;
  onError: (message: string) => void;
}

type Row =
  | { key: string; type: 'group'; id: string; group: VaultType }
  | { key: string; type: 'vault'; id: string; vault: Vault }
  | { key: string; type: 'node'; id: string; vault: Vault; node: TreeNode; depth: number };

interface MenuState {
  x: number;
  y: number;
  vaultId: string;
  node?: TreeNode;
}

const OVERSCAN = 6;

function sortNodes(nodes: TreeNode[], mode: TreeSortMode) {
  if (mode === 'manual') return nodes;
  return [...nodes].sort((left, right) => {
    if ((left.kind === 'folder') !== (right.kind === 'folder')) return left.kind === 'folder' ? -1 : 1;
    if (mode === 'name-asc') return left.name.localeCompare(right.name, 'zh-CN', { numeric: true });
    if (mode === 'name-desc') return right.name.localeCompare(left.name, 'zh-CN', { numeric: true });
    const field = mode === 'modified' ? 'updatedAt' : 'createdAt';
    return right[field].localeCompare(left[field]);
  });
}

function buildRows(vaults: Vault[], expandedIds: Set<string>, sortMode: TreeSortMode, showAllFiles: boolean): Row[] {
  const rows: Row[] = [];
  for (const group of ['personal', 'team'] as const) {
    const groupId = `group:${group}`;
    rows.push({ key: groupId, id: groupId, type: 'group', group });
    if (!expandedIds.has(groupId)) continue;
    for (const vault of vaults.filter((item) => item.type === group)) {
      const vaultId = `vault:${vault.id}`;
      rows.push({ key: vaultId, id: vaultId, type: 'vault', vault });
      if (!expandedIds.has(vaultId)) continue;
      const visit = (nodes: TreeNode[], depth: number) => {
        for (const node of sortNodes(nodes, sortMode)) {
          if (node.kind === 'asset' && !showAllFiles) continue;
          rows.push({ key: node.id, id: node.id, type: 'node', vault, node, depth });
          if (node.kind === 'folder' && expandedIds.has(node.id)) visit(node.children, depth + 1);
        }
      };
      visit(vault.nodes, 1);
    }
  }
  return rows;
}

function allFoldersExpanded(vaults: Vault[], expandedIds: Set<string>) {
  function visit(nodes: TreeNode[]): boolean {
    return nodes.every((node) => node.kind !== 'folder' || (expandedIds.has(node.id) && visit(node.children)));
  }
  return vaults.every((vault) => expandedIds.has(`vault:${vault.id}`) && visit(vault.nodes));
}

const actionLabels: Record<TreeAction, string> = {
  'new-note': '新建笔记',
  'new-folder': '新建目录',
  rename: '重命名',
  copy: '创建副本',
  delete: '移入回收站',
};

function ActionIcon({ action }: { action: TreeAction }) {
  if (action === 'new-note') return <FilePlus size={17} />;
  if (action === 'new-folder') return <FolderPlus size={17} />;
  if (action === 'rename') return <Pencil size={17} />;
  if (action === 'copy') return <Copy size={17} />;
  return <Trash2 size={17} />;
}

export function FileTree(props: FileTreeProps) {
  const {
    vaults, activeVaultId, expandedIds, selectedId, sortMode, autoReveal, showAllFiles, compact,
    onSortModeChange, onToggleAutoReveal, onExpandAll, onCollapseAll, onToggle, onSelect, onAction, onMove, onError,
  } = props;
  const containerRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<number | null>(null);
  const [viewport, setViewport] = useState({ top: 0, height: 600 });
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [sortMenuOpen, setSortMenuOpen] = useState(false);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const rowHeight = compact ? 34 : 40;
  const rows = useMemo(() => buildRows(vaults, expandedIds, sortMode, showAllFiles), [vaults, expandedIds, sortMode, showAllFiles]);
  const start = Math.max(0, Math.floor(viewport.top / rowHeight) - OVERSCAN);
  const end = Math.min(rows.length, Math.ceil((viewport.top + viewport.height) / rowHeight) + OVERSCAN);
  const everythingExpanded = allFoldersExpanded(vaults, expandedIds);
  // 目录树同一时间只有一个可聚焦行：优先键盘焦点，其次选中行，最后首行
  const focusableId = rows.some((row) => row.id === focusedId)
    ? focusedId
    : rows.some((row) => row.id === selectedId)
      ? selectedId
      : rows[0]?.id ?? null;

  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      setViewport((current) => ({ ...current, height: entry.contentRect.height }));
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    window.addEventListener('click', close);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('resize', close);
    };
  }, [menu]);

  useEffect(() => {
    if (!sortMenuOpen) return;
    const close = () => setSortMenuOpen(false);
    window.addEventListener('click', close);
    return () => window.removeEventListener('click', close);
  }, [sortMenuOpen]);

  useEffect(() => () => {
    if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
  }, []);

  useEffect(() => {
    if (!autoReveal || !selectedId || !containerRef.current) return;
    const index = rows.findIndex((row) => row.id === selectedId);
    if (index < 0) return;
    containerRef.current.scrollTo({
      top: Math.max(0, index * rowHeight - containerRef.current.clientHeight / 2),
      behavior: 'auto',
    });
  }, [autoReveal, selectedId, rows, rowHeight]);

  function openMenu(event: React.MouseEvent, vaultId: string, node?: TreeNode) {
    event.preventDefault();
    event.stopPropagation();
    const bounds = event.currentTarget.getBoundingClientRect();
    const x = event.clientX || bounds.right - 32;
    const y = event.clientY || bounds.bottom;
    setMenu({ x: Math.min(x, window.innerWidth - 196), y: Math.min(y, window.innerHeight - 280), vaultId, node });
  }

  // 目标行可能还没渲染出来，先滚动到对应位置，等虚拟列表补齐后再聚焦
  function moveFocus(targetIndex: number) {
    const target = rows[targetIndex];
    const container = containerRef.current;
    if (!target || !container) return;
    setFocusedId(target.id);
    const top = targetIndex * rowHeight;
    if (top < container.scrollTop || top + rowHeight > container.scrollTop + container.clientHeight) {
      container.scrollTo({ top: Math.max(0, top - container.clientHeight / 2), behavior: 'auto' });
    }
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        container.querySelector<HTMLElement>(`[data-row-id="${CSS.escape(target.id)}"]`)?.focus();
      });
    });
  }

  function actionsFor(node?: TreeNode): TreeAction[] {
    if (!node) return ['new-note', 'new-folder'];
    if (node.kind === 'folder') return ['new-note', 'new-folder', 'rename', 'copy', 'delete'];
    if (node.kind === 'asset') return ['rename', 'delete'];
    return ['rename', 'copy', 'delete'];
  }

  function startDrag(event: React.DragEvent, vaultId: string, node: TreeNode) {
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('application/x-moni-node', JSON.stringify({ vaultId, nodeId: node.id }));
  }

  function drop(event: React.DragEvent, vaultId: string, targetFolderId: string | null) {
    event.preventDefault();
    setDropTarget(null);
    const payload = JSON.parse(event.dataTransfer.getData('application/x-moni-node')) as { vaultId: string; nodeId: string };
    if (payload.vaultId !== vaultId) {
      onError('跨 Vault 移动需要通过导出与导入完成。');
      return;
    }
    onMove(payload.vaultId, payload.nodeId, targetFolderId);
  }

  return (
    <div className="file-tree-shell">
      <div className="file-tree-toolbar" role="toolbar" aria-label="目录工具">
        <Tooltip title="新建笔记" placement="bottom"><Button type="text" size="small" className="file-tool-button" icon={<FilePlus size={17} />} aria-label="新建笔记" onClick={() => onAction('new-note', activeVaultId)} /></Tooltip>
        <Tooltip title="新建目录" placement="bottom"><Button type="text" size="small" className="file-tool-button" icon={<FolderPlus size={17} />} aria-label="新建目录" onClick={() => onAction('new-folder', activeVaultId)} /></Tooltip>
        <div className="tree-sort-wrapper" onClick={(event) => event.stopPropagation()}>
          <Tooltip title="排序" placement="bottom"><Button type="text" size="small" className="file-tool-button" icon={<ArrowUpDown size={17} />} aria-label="排序" aria-expanded={sortMenuOpen} onClick={() => setSortMenuOpen((open) => !open)} /></Tooltip>
          <AnimatePresence>
            {sortMenuOpen ? (
              <motion.div className="tree-sort-menu" initial={{ opacity: 0, scale: 0.96, y: -5 }} animate={{ opacity: 1, scale: 1, y: 0 }} exit={{ opacity: 0, scale: 0.97, y: -3 }}>
                <div className="tree-sort-options" role="menu" aria-label="目录排序方式">
                  {([
                    { label: '手动顺序', value: 'manual' },
                    { label: '名称（升序）', value: 'name-asc' },
                    { label: '名称（降序）', value: 'name-desc' },
                    { label: '最近修改', value: 'modified' },
                    { label: '创建时间', value: 'created' },
                  ] as const).map((option) => (
                    <div
                      key={option.value}
                      className={`tree-sort-option${sortMode === option.value ? ' is-active' : ''}`}
                      role="menuitemradio"
                      aria-checked={sortMode === option.value}
                      tabIndex={0}
                      onClick={() => {
                        onSortModeChange(option.value);
                        setSortMenuOpen(false);
                      }}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault();
                          onSortModeChange(option.value);
                          setSortMenuOpen(false);
                        }
                      }}
                    >
                      {sortMode === option.value ? <Check size={15} /> : <span className="tree-sort-placeholder" />}
                      <span>{option.label}</span>
                    </div>
                  ))}
                </div>
              </motion.div>
            ) : null}
          </AnimatePresence>
        </div>
        <Tooltip title={autoReveal ? '关闭自动定位当前文件' : '自动定位当前文件'} placement="bottom">
          <Button type="text" size="small" className="file-tool-button" icon={<Crosshair size={17} />} aria-label="自动定位当前文件" aria-pressed={autoReveal} onClick={onToggleAutoReveal} />
        </Tooltip>
        <Tooltip title={everythingExpanded ? '折叠全部目录' : '展开全部目录'} placement="bottom">
          <Button
            type="text"
            size="small"
            className="file-tool-button"
            icon={everythingExpanded ? <ChevronsUp size={17} /> : <ChevronsDown size={17} />}
            aria-label={everythingExpanded ? '折叠全部目录' : '展开全部目录'}
            onClick={everythingExpanded ? onCollapseAll : onExpandAll}
          />
        </Tooltip>
      </div>
      <Scrollbar
        className="file-tree"
        ref={containerRef}
        height="100%"
        thumbColor="var(--animal-primary-color-active)"
        thumbSize={8}
        role="tree"
        aria-label="仓库目录"
        onScroll={(event) => {
          if (frameRef.current !== null) return;
          const top = event.currentTarget.scrollTop;
          frameRef.current = requestAnimationFrame(() => {
            setViewport((current) => ({ ...current, top }));
            frameRef.current = null;
          });
        }}
      >
        <div className="file-tree-spacer" style={{ height: rows.length * rowHeight }}>
          {rows.slice(start, end).map((row, visibleIndex) => {
            const index = start + visibleIndex;
            const expanded = expandedIds.has(row.id);
            const isSelected = row.type === 'node' && row.node.id === selectedId;
            const isDropTarget = dropTarget === row.id;
            return (
              <div
                key={row.key}
                data-row-id={row.id}
                className={`tree-row tree-row-${row.type}${isSelected ? ' is-selected' : ''}${isDropTarget ? ' is-drop-target' : ''}`}
                style={{ height: rowHeight, transform: `translateY(${index * rowHeight}px)`, paddingLeft: row.type === 'node' ? 10 + row.depth * 16 : 10 }}
                role="treeitem"
                aria-level={row.type === 'node' ? row.depth + 1 : 1}
                aria-expanded={row.type === 'node' && row.node.kind === 'note' ? undefined : expanded}
                aria-selected={isSelected}
                tabIndex={row.id === focusableId ? 0 : -1}
                onClick={() => {
                  setFocusedId(row.id);
                  if (row.type === 'node') {
                    if (row.node.kind === 'folder') onToggle(row.node.id);
                    else onSelect(row.vault.id, row.node.id);
                  } else onToggle(row.id);
                }}
                onContextMenu={(event) => {
                  if (row.type === 'vault') openMenu(event, row.vault.id);
                  if (row.type === 'node') openMenu(event, row.vault.id, row.node);
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    if (row.type === 'node' && row.node.kind !== 'folder') onSelect(row.vault.id, row.node.id);
                    else onToggle(row.id);
                  }
                  if (event.key === 'ArrowRight' && !expanded) onToggle(row.id);
                  if (event.key === 'ArrowLeft' && expanded) onToggle(row.id);
                  if (event.key === 'ArrowDown') {
                    event.preventDefault();
                    moveFocus(Math.min(rows.length - 1, index + 1));
                  }
                  if (event.key === 'ArrowUp') {
                    event.preventDefault();
                    moveFocus(Math.max(0, index - 1));
                  }
                  if (event.key === 'Home') {
                    event.preventDefault();
                    moveFocus(0);
                  }
                  if (event.key === 'End') {
                    event.preventDefault();
                    moveFocus(rows.length - 1);
                  }
                }}
                draggable={row.type === 'node'}
                onDragStart={(event) => {
                  if (row.type === 'node') startDrag(event, row.vault.id, row.node);
                }}
                onDragOver={(event) => {
                  if (row.type === 'vault' || (row.type === 'node' && row.node.kind === 'folder')) {
                    event.preventDefault();
                    event.dataTransfer.dropEffect = 'move';
                    setDropTarget(row.id);
                  }
                }}
                onDragLeave={() => setDropTarget(null)}
                onDrop={(event) => {
                  if (row.type === 'vault') drop(event, row.vault.id, null);
                  if (row.type === 'node' && row.node.kind === 'folder') drop(event, row.vault.id, row.node.id);
                }}
              >
                {row.type === 'group' ? (
                  <>
                    {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                    <span className="tree-group-name">{row.group === 'personal' ? '个人空间' : '团队空间'}</span>
                    <span className="tree-count">{vaults.filter((vault) => vault.type === row.group).length}</span>
                  </>
                ) : null}
                {row.type === 'vault' ? (
                  <>
                    <span className={`tree-vault-icon is-${row.vault.type}`}>
                      {row.vault.type === 'personal' ? <Leaf size={18} /> : <Users size={18} />}
                    </span>
                    <span className="tree-vault-name">{row.vault.name}</span>
                    <span className="tree-count">{listNotes(row.vault.nodes).length}</span>
                    <Button type="text" size="small" className="tree-more" icon={<MoreHorizontal size={16} />} aria-label={`${row.vault.name}更多操作`} onClick={(event) => openMenu(event, row.vault.id)} />
                  </>
                ) : null}
                {row.type === 'node' ? (
                  <>
                    <span className="tree-node-icon">
                      {row.node.kind === 'folder' ? (expanded ? <FolderOpen size={18} /> : <Folder size={18} />)
                        : row.node.kind === 'note' ? <FileText size={18} /> : <File size={18} />}
                    </span>
                    <span className="tree-node-name">{row.node.name}</span>
                    <Button type="text" size="small" className="tree-more" icon={<MoreHorizontal size={16} />} aria-label={`${row.node.name}更多操作`} onClick={(event) => openMenu(event, row.vault.id, row.node)} />
                  </>
                ) : null}
              </div>
            );
          })}
        </div>
      </Scrollbar>
      {menu ? (
        <div className="tree-context-menu" style={{ left: menu.x, top: menu.y }} onClick={(event) => event.stopPropagation()}>
          {actionsFor(menu.node).map((action) => (
            <Button
              key={action}
              type="text"
              size="small"
              icon={<ActionIcon action={action} />}
              danger={action === 'delete'}
              onClick={() => {
                onAction(action, menu.vaultId, menu.node?.id);
                setMenu(null);
              }}
            >
              {actionLabels[action]}
            </Button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
