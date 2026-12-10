import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { Button, NoData, Scrollbar } from 'animal-island-ui';
import { AppTooltip as Tooltip } from './AppTooltip';
import {
  ArrowUpDown,
  Check,
  ChevronsDown,
  ChevronsUp,
  Crosshair,
  File,
  FilePlus,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  MoreHorizontal,
  Plus,
} from 'lucide-react';
import { containsNode } from '../lib/workspace';
import { useApp } from '../app/AppContext';
import { motionInitial } from '../app/motion';
import type { SortMode, TreeNode, Vault } from '../types';

export type TreeAction = 'new-note' | 'new-folder' | 'rename' | 'copy' | 'delete';

interface FileTreeProps {
  vault: Vault;
  expandedIds: Set<string>;
  selectedId: string | null;
  sortMode: SortMode;
  autoReveal: boolean;
  showAllFiles: boolean;
  compact: boolean;
  /** 上次保存的浏览位置，挂载时恢复。 */
  scrollTop: number;
  /** 每次推进都把选中行滚动到可见位置。 */
  revealToken: number;
  onScrollTopChange: (top: number) => void;
  onSortModeChange: (mode: SortMode) => void;
  onToggleAutoReveal: () => void;
  onExpandAll: () => void;
  onCollapseAll: () => void;
  onToggle: (id: string) => void;
  onActivate: (nodeId: string) => void;
  onSelect: (nodeId: string) => void;
  onAction: (action: TreeAction, nodeId?: string) => void;
  onMove: (nodeId: string, targetFolderId: string | null) => void;
  onError: (message: string) => void;
}

interface Row {
  id: string;
  node: TreeNode;
  depth: number;
}

const OVERSCAN = 6;
const ROOT_DROP = '__root__';

function sortNodes(nodes: TreeNode[], mode: SortMode) {
  if (mode === 'manual') return nodes;
  return [...nodes].sort((left, right) => {
    if ((left.kind === 'folder') !== (right.kind === 'folder')) return left.kind === 'folder' ? -1 : 1;
    if (mode === 'name-asc') return left.name.localeCompare(right.name, 'zh-CN', { numeric: true });
    if (mode === 'name-desc') return right.name.localeCompare(left.name, 'zh-CN', { numeric: true });
    const field = mode === 'modified' ? 'updatedAt' : 'createdAt';
    return right[field].localeCompare(left[field]);
  });
}

function buildRows(nodes: TreeNode[], expandedIds: Set<string>, sortMode: SortMode, showAllFiles: boolean): Row[] {
  const rows: Row[] = [];
  const visit = (items: TreeNode[], depth: number) => {
    for (const node of sortNodes(items, sortMode)) {
      if (node.kind === 'asset' && !showAllFiles) continue;
      rows.push({ id: node.id, node, depth });
      if (node.kind === 'folder' && expandedIds.has(node.id)) visit(node.children, depth + 1);
    }
  };
  visit(nodes, 0);
  return rows;
}

function allFoldersExpanded(nodes: TreeNode[], expandedIds: Set<string>) {
  function visit(items: TreeNode[]): boolean {
    return items.every((node) => node.kind !== 'folder' || (expandedIds.has(node.id) && visit(node.children)));
  }
  return visit(nodes);
}

export function FileTree(props: FileTreeProps) {
  const {
    vault, expandedIds, selectedId, sortMode, autoReveal, showAllFiles, compact, scrollTop, revealToken,
    onScrollTopChange, onSortModeChange, onToggleAutoReveal, onExpandAll, onCollapseAll, onToggle, onActivate, onSelect, onAction, onMove, onError,
  } = props;
  const { motionDisabled } = useApp();
  const containerRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<number | null>(null);
  const [viewport, setViewport] = useState({ top: scrollTop, height: 600 });
  const [sortMenuOpen, setSortMenuOpen] = useState(false);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const rowHeight = compact ? 34 : 40;
  const rows = useMemo(() => buildRows(vault.nodes, expandedIds, sortMode, showAllFiles), [vault.nodes, expandedIds, sortMode, showAllFiles]);
  const start = Math.max(0, Math.floor(viewport.top / rowHeight) - OVERSCAN);
  const end = Math.min(rows.length, Math.ceil((viewport.top + viewport.height) / rowHeight) + OVERSCAN);
  const everythingExpanded = allFoldersExpanded(vault.nodes, expandedIds);
  // 目录树同一时间只有一个可聚焦行：优先键盘焦点，其次选中行，最后首行
  const focusableId = rows.some((row) => row.id === focusedId)
    ? focusedId
    : rows.some((row) => row.id === selectedId)
      ? selectedId
      : rows[0]?.id ?? null;
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const revealRef = useRef({ selectedId, revealToken });

  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      setViewport((current) => ({ ...current, height: entry.contentRect.height }));
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // 恢复上次保存的浏览位置；首次挂载不执行自动定位
  useLayoutEffect(() => {
    const element = containerRef.current;
    if (element) element.scrollTop = scrollTop;
  }, [scrollTop]);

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
    const previous = revealRef.current;
    if (previous.selectedId === selectedId && previous.revealToken === revealToken) return;
    revealRef.current = { selectedId, revealToken };
    if (!autoReveal || !selectedId) return;
    const index = rowsRef.current.findIndex((row) => row.id === selectedId);
    if (index < 0) return;
    containerRef.current?.scrollTo({
      top: Math.max(0, index * rowHeight - (containerRef.current.clientHeight || 600) / 2),
      behavior: 'auto',
    });
  }, [autoReveal, selectedId, revealToken, rowHeight]);

  function openMenu(event: React.MouseEvent, node: TreeNode) {
    event.preventDefault();
    event.stopPropagation();
    const element = event.currentTarget.closest<HTMLElement>('[data-menu-context]');
    if (!element) throw new Error('目录行缺少菜单目标。');
    window.dispatchEvent(new CustomEvent('moni:context-menu', {
      detail: {
        scope: 'tree',
        element,
        vaultId: vault.id,
        nodeId: node.id,
        noteId: node.kind === 'note' ? node.id : undefined,
        rootPath: element.dataset.rootPath,
      },
    }));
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

  function startDrag(event: React.DragEvent, node: TreeNode) {
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('application/x-moni-node', JSON.stringify({ vaultId: vault.id, nodeId: node.id }));
  }

  function drop(event: React.DragEvent, targetFolderId: string | null) {
    event.preventDefault();
    event.stopPropagation();
    setDropTarget(null);
    const payload = JSON.parse(event.dataTransfer.getData('application/x-moni-node')) as { vaultId: string; nodeId: string };
    if (payload.vaultId !== vault.id) {
      onError('内容只能在本仓库内移动，跨仓库移动请使用导出与导入。');
      return;
    }
    const source = rows.find((row) => row.id === payload.nodeId)?.node;
    if (!source) {
      onError('要移动的内容已经不在目录中，请重新拖动。');
      return;
    }
    if (targetFolderId && source.kind === 'folder' && (source.id === targetFolderId || containsNode(source, targetFolderId))) {
      onError('目录不能移动到自身或自己的子目录中。');
      return;
    }
    onMove(payload.nodeId, targetFolderId);
  }

  return (
    <div className="file-tree-shell" data-menu-context="tree-blank" data-shortcut-scope="tree" data-vault-id={vault.id} data-root-path={vault.rootPath}>
      <div className="file-tree-toolbar" role="toolbar" aria-label="目录工具">
        <Tooltip title="新建笔记" placement="bottom"><Button type="text" size="small" className="file-tool-button" icon={<FilePlus size={16} />} aria-label="新建笔记" onClick={() => onAction('new-note')} /></Tooltip>
        <Tooltip title="新建目录" placement="bottom"><Button type="text" size="small" className="file-tool-button" icon={<FolderPlus size={16} />} aria-label="新建目录" onClick={() => onAction('new-folder')} /></Tooltip>
        <div className="tree-sort-wrapper" onClick={(event) => event.stopPropagation()}>
          <Tooltip title="排序" placement="bottom"><Button type="text" size="small" className="file-tool-button" icon={<ArrowUpDown size={16} />} aria-label="排序" aria-expanded={sortMenuOpen} onClick={() => setSortMenuOpen((open) => !open)} /></Tooltip>
          <AnimatePresence>
            {sortMenuOpen ? (
              <motion.div className="tree-sort-menu" initial={motionInitial(motionDisabled, { scale: 0.96, y: -5 })} animate={{ scale: 1, y: 0 }} exit={{ opacity: 0, scale: 0.97, y: -3 }}>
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
                      {sortMode === option.value ? <Check size={16} /> : <span className="tree-sort-placeholder" />}
                      <span>{option.label}</span>
                    </div>
                  ))}
                </div>
              </motion.div>
            ) : null}
          </AnimatePresence>
        </div>
        <Tooltip title={autoReveal ? '关闭自动定位当前文件' : '自动定位当前文件'} placement="bottom">
          <Button type="text" size="small" className="file-tool-button" icon={<Crosshair size={16} />} aria-label="自动定位当前文件" aria-pressed={autoReveal} onClick={onToggleAutoReveal} />
        </Tooltip>
        <Tooltip title={everythingExpanded ? '折叠全部目录' : '展开全部目录'} placement="bottom">
          <Button
            type="text"
            size="small"
            className="file-tool-button"
            icon={everythingExpanded ? <ChevronsUp size={16} /> : <ChevronsDown size={16} />}
            aria-label={everythingExpanded ? '折叠全部目录' : '展开全部目录'}
            onClick={everythingExpanded ? onCollapseAll : onExpandAll}
          />
        </Tooltip>
      </div>
      <div
        className="file-tree-area"
        onDragOver={(event) => {
          if (event.target instanceof HTMLElement && event.target.closest('[data-row-id]')) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = 'move';
          setDropTarget(ROOT_DROP);
        }}
        onDragLeave={(event) => {
          if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
          setDropTarget(null);
        }}
        onDrop={(event) => {
          if (event.target instanceof HTMLElement && event.target.closest('[data-row-id]')) return;
          drop(event, null);
        }}
      >
        <Scrollbar
          className={`file-tree${dropTarget === ROOT_DROP ? ' is-drop-target' : ''}`}
          ref={containerRef}
          height="100%"
          thumbColor="var(--animal-primary-color-active)"
          thumbSize={8}
          role="tree"
          aria-label={`${vault.name}的目录`}
          onScroll={(event) => {
            const top = event.currentTarget.scrollTop;
            onScrollTopChange(top);
            if (frameRef.current !== null) return;
            frameRef.current = requestAnimationFrame(() => {
              setViewport((current) => ({ ...current, top }));
              frameRef.current = null;
            });
          }}
        >
          {rows.length === 0 ? (
            <NoData
              className="file-tree-empty"
              size="small"
              variant="simple"
              icon={<FileText size={34} />}
              title={vault.nodes.length === 0 ? '仓库中还没有笔记' : '当前筛选条件下没有内容'}
              description={vault.nodes.length === 0 ? '新建一篇 Markdown 笔记，直接开始记录。' : '在排序菜单或文件设置中显示全部类型的文件。'}
              extra={<Button type="primary" size="small" icon={<Plus size={16} />} onClick={() => onAction('new-note')}>新建笔记</Button>}
            />
          ) : (
            <div className="file-tree-spacer" style={{ height: rows.length * rowHeight }}>
              {rows.slice(start, end).map((row, visibleIndex) => {
                const index = start + visibleIndex;
                const expanded = expandedIds.has(row.id);
                const isSelected = row.id === selectedId;
                const isDropTarget = dropTarget === row.id;
                const isFolder = row.node.kind === 'folder';
                return (
                  <div
                    key={row.id}
                    data-row-id={row.id}
                    className={`tree-row tree-row-${row.node.kind}${isSelected ? ' is-selected' : ''}${isDropTarget ? ' is-drop-target' : ''}`}
                    data-slot="tree-item"
                    style={{ height: rowHeight, transform: `translateY(${index * rowHeight}px)`, paddingLeft: 10 + row.depth * 16 }}
                    role="treeitem"
                    aria-level={row.depth + 1}
                    aria-expanded={isFolder ? expanded : undefined}
                    aria-selected={isSelected}
                    tabIndex={row.id === focusableId ? 0 : -1}
                    data-menu-context={`tree-${row.node.kind}`}
                    data-shortcut-scope="tree"
                    data-vault-id={vault.id}
                    data-node-id={row.node.id}
                    data-note-id={row.node.kind === 'note' ? row.node.id : undefined}
                    data-root-path={vault.rootPath}
                    onClick={() => {
                      setFocusedId(row.id);
                      onActivate(row.node.id);
                      if (isFolder) onToggle(row.node.id);
                      else onSelect(row.node.id);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === ' ') {
                        event.preventDefault();
                        if (isFolder) onToggle(row.node.id);
                        else onSelect(row.node.id);
                      }
                      if (event.key === 'ArrowRight' && isFolder && !expanded) onToggle(row.node.id);
                      if (event.key === 'ArrowLeft' && expanded) onToggle(row.node.id);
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
                    draggable
                    onDragStart={(event) => startDrag(event, row.node)}
                    onDragOver={(event) => {
                      if (!isFolder) return;
                      event.preventDefault();
                      event.stopPropagation();
                      event.dataTransfer.dropEffect = 'move';
                      setDropTarget(row.node.id);
                    }}
                    onDragLeave={() => {
                      if (dropTarget === row.node.id) setDropTarget(null);
                    }}
                    onDrop={(event) => {
                      if (isFolder) drop(event, row.node.id);
                    }}
                  >
                    <span className="tree-node-icon">
                      {isFolder ? (expanded ? <FolderOpen size={18} /> : <Folder size={18} />)
                        : row.node.kind === 'note' ? <FileText size={18} /> : <File size={18} />}
                    </span>
                    <span className="tree-node-name">{row.node.name}</span>
                    <Button type="text" size="small" className="tree-more" icon={<MoreHorizontal size={14} />} aria-label={`${row.node.name}更多操作`} onClick={(event) => openMenu(event, row.node)} />
                  </div>
                );
              })}
            </div>
          )}
        </Scrollbar>
      </div>
    </div>
  );
}
