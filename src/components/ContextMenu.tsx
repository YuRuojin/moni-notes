import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion } from 'motion/react';
import {
  Bold,
  Clipboard,
  Copy,
  ExternalLink,
  FilePlus,
  FolderInput,
  FolderOpen,
  FolderPlus,
  Italic,
  Link2,
  MapPin,
  Pencil,
  RefreshCw,
  RotateCcw,
  Scissors,
  Settings,
  TextCursorInput,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';
import { commandBus, primaryBinding, type CommandContext, type CommandId } from '../commands/registry';
import type { AppSettings } from '../settings/model';
import { useApp } from '../app/AppContext';
import { motionInitial, motionTransition } from '../app/motion';
import './ContextMenu.css';

interface MenuState {
  x: number;
  y: number;
  context: CommandContext;
  kind: string;
}

function itemsFor(kind: string): (CommandId | 'separator')[] {
  switch (kind) {
    case 'editor':
      return ['editor.undo', 'editor.redo', 'separator', 'editor.cut', 'editor.copy', 'editor.paste', 'editor.selectAll', 'separator', 'editor.bold', 'editor.italic', 'editor.link'];
    case 'editor-link':
      return ['link.open', 'link.copyTarget', 'link.copyMarkdown', 'link.reveal', 'separator', 'editor.cut', 'editor.copy', 'editor.paste', 'editor.selectAll'];
    case 'editor-asset':
      return ['link.open', 'link.copyTarget', 'link.copyMarkdown', 'link.reveal'];
    case 'tree-note':
      return ['node.open', 'separator', 'node.rename', 'node.duplicate', 'node.move', 'node.delete', 'separator', 'node.reveal'];
    case 'tree-folder':
      return ['note.create', 'folder.create', 'separator', 'node.rename', 'node.duplicate', 'node.move', 'node.delete', 'separator', 'node.reveal'];
    case 'tree-asset':
      return ['node.open', 'separator', 'node.rename', 'node.duplicate', 'node.delete', 'separator', 'node.reveal'];
    case 'tree-blank':
      return ['note.create', 'folder.create', 'separator', 'tree.expandAll', 'tree.collapseAll'];
    case 'vault-menu':
      return ['vault.rescan', 'vault.reveal', 'separator', 'vault.settings', 'separator', 'vault.close'];
    case 'recent-vault':
      return ['vault.open', 'workspace.openNewWindow', 'separator', 'vault.reveal', 'vault.copy', 'vault.settings', 'separator', 'vault.relocate', 'vault.removeRecent'];
    case 'search-result':
      return ['node.open', 'link.reveal', 'node.duplicate', 'node.delete', 'separator', 'node.copyPath'];
    case 'outline':
      return ['outline.jump', 'outline.copyText', 'outline.copyLink'];
    case 'link':
      return ['link.open', 'link.copyTarget', 'link.copyMarkdown', 'link.reveal'];
    case 'backlink':
      return ['node.open', 'link.reveal', 'node.copyPath'];
    case 'input':
      return ['input.cut', 'input.copy', 'input.paste', 'input.selectAll'];
    case 'shortcut-recorder':
      return ['shortcut.cancel', 'shortcut.clear', 'shortcut.reset'];
    default:
      return [];
  }
}

function iconFor(command: CommandId) {
  if (command === 'workspace.openNewWindow') return <ExternalLink size={16} />;
  if (command.includes('undo')) return <Undo2 size={16} />;
  if (command.includes('redo')) return <RotateCcw size={16} />;
  if (command.includes('cut')) return <Scissors size={16} />;
  if (command.includes('copy') || command.includes('duplicate')) return <Copy size={16} />;
  if (command.includes('paste')) return <Clipboard size={16} />;
  if (command.includes('selectAll')) return <TextCursorInput size={16} />;
  if (command === 'editor.bold') return <Bold size={16} />;
  if (command === 'editor.italic') return <Italic size={16} />;
  if (command.includes('link')) return <Link2 size={16} />;
  if (command === 'note.create') return <FilePlus size={16} />;
  if (command === 'folder.create' || command === 'vault.create') return <FolderPlus size={16} />;
  if (command.includes('open') || command === 'workspace.openVault') return <FolderOpen size={16} />;
  if (command.includes('rename')) return <Pencil size={16} />;
  if (command.includes('delete')) return <Trash2 size={16} />;
  if (command.includes('move')) return <FolderInput size={16} />;
  if (command.includes('reveal') || command.includes('relocate')) return <MapPin size={16} />;
  if (command.includes('rescan')) return <RefreshCw size={16} />;
  if (command.includes('settings')) return <Settings size={16} />;
  if (command.includes('close') || command.includes('cancel') || command.includes('remove')) return <X size={16} />;
  if (command.includes('reset')) return <RotateCcw size={16} />;
  return <ExternalLink size={16} />;
}

function contextFromElement(element: HTMLElement): { context: CommandContext; kind: string } {
  const input = element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement ? element : null;
  const declared = element.closest<HTMLElement>('[data-menu-context]');
  if (!declared && input) {
    return { kind: 'input', context: { scope: 'input', input, element: input } };
  }
  if (!declared) return { kind: '', context: { scope: 'global', element } };
  const kind = declared.dataset.menuContext ?? '';
  const scope = kind === 'editor' || kind === 'editor-link' || kind === 'editor-asset' ? 'editor'
    : kind.startsWith('tree-') ? 'tree'
      : kind === 'recent-vault' ? 'launcher'
        : kind === 'input' ? 'input' : 'global';
  const context: CommandContext = {
    scope,
    element: declared,
    vaultId: declared.dataset.vaultId,
    nodeId: declared.dataset.nodeId,
    noteId: declared.dataset.noteId,
    targetFolderId: declared.dataset.targetFolderId,
    position: declared.dataset.position === undefined ? undefined : Number(declared.dataset.position),
    text: declared.dataset.text,
    linkTarget: declared.dataset.linkTarget,
    linkKind: declared.dataset.linkKind as 'wiki' | 'external' | 'asset' | undefined,
    markdown: declared.dataset.markdown,
    rootPath: declared.dataset.rootPath,
    commandId: declared.dataset.commandId,
    input: input ?? undefined,
  };
  if (kind === 'input' && !context.input) {
    context.input = declared.querySelector<HTMLInputElement | HTMLTextAreaElement>('input,textarea') ?? undefined;
  }
  return { context, kind };
}

export function ContextMenuProvider({ settings, children }: { settings: AppSettings; children: ReactNode }) {
  const [menu, setMenu] = useState<MenuState | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const { motionDisabled } = useApp();

  const close = useCallback((restoreFocus = true) => {
    setMenu(null);
    if (restoreFocus) requestAnimationFrame(() => returnFocus.current?.focus());
  }, []);

  const open = useCallback((kind: string, context: CommandContext, x: number, y: number) => {
    if (!itemsFor(kind).length) {
      setMenu(null);
      return;
    }
    returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    commandBus.activateTarget(context);
    setMenu({ kind, context, x, y });
  }, []);

  useEffect(() => {
    const handle = (event: MouseEvent) => {
      event.preventDefault();
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (!target) return;
      const { context, kind } = contextFromElement(target);
      open(kind, context, event.clientX, event.clientY);
    };
    const keyboard = (event: Event) => {
      const context = (event as CustomEvent<CommandContext>).detail;
      const element = context.element ?? document.activeElement;
      if (!(element instanceof HTMLElement)) return;
      const resolved = context.element ? { context, kind: element.dataset.menuContext ?? '' } : contextFromElement(element);
      const bounds = element.getBoundingClientRect();
      open(resolved.kind, resolved.context, bounds.left + 12, bounds.bottom + 4);
    };
    document.addEventListener('contextmenu', handle, true);
    window.addEventListener('moni:context-menu', keyboard);
    return () => {
      document.removeEventListener('contextmenu', handle, true);
      window.removeEventListener('moni:context-menu', keyboard);
    };
  }, [open]);

  useEffect(() => {
    if (!menu) return;
    const pointer = (event: PointerEvent) => {
      if (event.target instanceof Node && !menuRef.current?.contains(event.target)) close(false);
    };
    const blur = () => close(false);
    const resize = () => close(false);
    window.addEventListener('pointerdown', pointer, true);
    window.addEventListener('blur', blur);
    window.addEventListener('resize', resize);
    return () => {
      window.removeEventListener('pointerdown', pointer, true);
      window.removeEventListener('blur', blur);
      window.removeEventListener('resize', resize);
    };
  }, [menu, close]);

  useLayoutEffect(() => {
    if (!menu || !menuRef.current) return;
    const bounds = menuRef.current.getBoundingClientRect();
    const x = menu.x + bounds.width > window.innerWidth - 8 ? Math.max(8, menu.x - bounds.width) : menu.x;
    const y = menu.y + bounds.height > window.innerHeight - 8 ? Math.max(8, menu.y - bounds.height) : menu.y;
    const clampedX = Math.min(x, Math.max(8, window.innerWidth - bounds.width - 8));
    const clampedY = Math.min(y, Math.max(8, window.innerHeight - bounds.height - 8));
    if (clampedX !== menu.x || clampedY !== menu.y) setMenu((current) => current ? { ...current, x: clampedX, y: clampedY } : current);
    menuRef.current.querySelector<HTMLButtonElement>('.context-menu-item:not(:disabled)')?.focus();
  }, [menu?.kind, menu?.x, menu?.y]);

  function focusRelative(direction: number) {
    const items = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>('.context-menu-item:not(:disabled)') ?? [])];
    if (!items.length) return;
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    items[(index + direction + items.length) % items.length].focus();
  }

  async function execute(command: CommandId) {
    if (!menu) return;
    const context = menu.context;
    close();
    await commandBus.execute(command, context);
  }

  return (
    <>
      {children}
      {createPortal(
        <AnimatePresence>
          {menu ? (
            <motion.div
              key="application-context-menu"
              ref={menuRef}
              className="application-context-menu"
              data-slot="popover"
              style={{ left: menu.x, top: menu.y }}
              role="menu"
              aria-label="上下文操作"
              data-shortcut-scope="menu"
              initial={motionInitial(motionDisabled, { scale: 0.92, y: -6 })}
              animate={{ scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.97, y: -2 }}
              transition={motionTransition(motionDisabled, { duration: 0.18, ease: [0.34, 1.56, 0.64, 1] })}
              onContextMenu={(event) => event.preventDefault()}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.preventDefault();
                  close();
                } else if (event.key === 'ArrowDown') {
                  event.preventDefault();
                  focusRelative(1);
                } else if (event.key === 'ArrowUp') {
                  event.preventDefault();
                  focusRelative(-1);
                } else if (event.key === 'Home' || event.key === 'End') {
                  event.preventDefault();
                  const items = menuRef.current?.querySelectorAll<HTMLButtonElement>('.context-menu-item:not(:disabled)');
                  const target = event.key === 'Home' ? items?.[0] : items?.[items.length - 1];
                  target?.focus();
                } else if (event.key === 'Tab') {
                  event.preventDefault();
                  close();
                }
              }}
            >
              {itemsFor(menu.kind).filter((command) => command === 'separator' || commandBus.isVisible(command, menu.context)).map((command, index) => {
                if (command === 'separator') return <div className="context-menu-separator" role="separator" key={`separator-${index}`} />;
                const definition = commandBus.getDefinition(command);
                const enabled = commandBus.canExecute(command, menu.context);
                const shortcut = primaryBinding(settings, command);
                return (
                  <button
                    type="button"
                    className={`context-menu-item${command === 'node.delete' ? ' is-danger' : ''}`}
                    role="menuitem"
                    disabled={!enabled}
                    key={command}
                    onClick={() => void execute(command)}
                  >
                    {iconFor(command)}
                    <span>{definition.label}</span>
                    {shortcut ? <kbd>{shortcut}</kbd> : null}
                  </button>
                );
              })}
            </motion.div>
          ) : null}
        </AnimatePresence>,
        document.body,
      )}
    </>
  );
}
