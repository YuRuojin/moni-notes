import { bindingsFor, commandBus, listCommandDefinitions, type CommandContext, type CommandDefinition, type CommandId, type CommandScope } from './registry';
import type { AppSettings } from '../settings/model';

const modifierKeys = new Set(['Control', 'Shift', 'Alt', 'Meta', 'OS']);
const destructive = new Set<CommandId>(['node.delete', 'node.duplicate', 'node.move']);

export function normalizeKeyEvent(event: KeyboardEvent): string | null {
  if (modifierKeys.has(event.key)) return null;
  const isMac = navigator.platform.toLowerCase().includes('mac');
  const parts: string[] = [];
  if (event.ctrlKey || isMac && event.metaKey) parts.push('Ctrl');
  if (event.altKey) parts.push('Alt');
  if (event.shiftKey) parts.push('Shift');
  if (event.metaKey && !isMac) parts.push('Meta');
  let key = event.key;
  if (event.code.startsWith('Key')) key = event.code.slice(3);
  else if (event.code.startsWith('Digit') && !event.shiftKey) key = event.code.slice(5);
  else if (event.code.startsWith('Numpad')) key = `Numpad${event.code.slice(6)}`;
  if (key === ' ') key = 'Space';
  if (key.length === 1 && /[a-z]/i.test(key)) key = key.toUpperCase();
  parts.push(key);
  return parts.join('+');
}

export function validateBinding(binding: string): string | null {
  if (!binding.trim()) return '请输入快捷键。';
  const parts = binding.split('+');
  const key = parts.at(-1);
  if (!key || modifierKeys.has(key)) return '快捷键必须包含一个非修饰键。';
  if (['Alt+F4', 'Ctrl+Alt+Delete', 'Meta+L', 'Meta+Q'].includes(binding)) return '该组合键由操作系统保留。';
  if (/^[A-Z0-9]$/.test(key) && parts.length === 1) return '字母和数字快捷键必须包含修饰键。';
  return null;
}

function scopesOverlap(left: CommandScope[], right: CommandScope[]) {
  const leftGlobal = left.includes('global');
  const rightGlobal = right.includes('global');
  if (leftGlobal || rightGlobal) return true;
  return left.some((scope) => right.includes(scope));
}

export function findBindingConflict(settings: AppSettings, commandId: CommandId, binding: string): CommandDefinition | null {
  for (const definition of listCommandDefinitions()) {
    if (definition.id === commandId) continue;
    if (bindingsFor(settings, definition.id).includes(binding) && scopesOverlap(commandBus.getDefinition(commandId).scopes, definition.scopes)) {
      return definition;
    }
  }
  return null;
}

function activeContext(): { context: CommandContext; scopes: CommandScope[]; blocked: boolean } {
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  if (!active) return { context: { scope: 'global' }, scopes: ['global'], blocked: false };
  if (active.closest('[data-shortcut-recording="true"]') || active.closest('[data-shortcut-scope="menu"]') || active.closest('[role="dialog"]')) {
    return { context: { scope: 'dialog', element: active }, scopes: [], blocked: true };
  }
  const input = active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement || active.isContentEditable && !active.closest('.cm-content');
  const declared = active.closest<HTMLElement>('[data-shortcut-scope]');
  const scope = input ? 'input' : declared?.dataset.shortcutScope as CommandScope | undefined;
  const target = active.closest<HTMLElement>('[data-vault-id]');
  const context: CommandContext = {
    scope: scope ?? 'global',
    element: declared ?? active,
    vaultId: target?.dataset.vaultId,
    nodeId: target?.dataset.nodeId,
    noteId: target?.dataset.noteId,
    input: input && (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) ? active : undefined,
  };
  if (scope === 'editor') return { context, scopes: ['editor', 'global'], blocked: false };
  if (scope === 'tree') return { context, scopes: ['tree', 'global'], blocked: false };
  if (scope === 'launcher') return { context, scopes: ['launcher', 'global'], blocked: false };
  if (scope === 'input') return { context, scopes: ['input'], blocked: false };
  return { context, scopes: ['global'], blocked: false };
}

export function resolveShortcut(event: KeyboardEvent, settings: AppSettings): { id: CommandId; context: CommandContext } | null {
  if (event.isComposing || event.keyCode === 229) return null;
  const { context, scopes, blocked } = activeContext();
  if (blocked) return null;
  const binding = normalizeKeyEvent(event);
  if (!binding) return null;
  const candidates = listCommandDefinitions().filter((definition) => {
    return definition.scopes.some((scope) => scopes.includes(scope)) && bindingsFor(settings, definition.id).includes(binding);
  }).sort((left, right) => {
    const leftGlobal = left.scopes.includes('global') ? 1 : 0;
    const rightGlobal = right.scopes.includes('global') ? 1 : 0;
    return leftGlobal - rightGlobal;
  });
  const definition = candidates[0];
  if (!definition) return null;
  if (event.repeat && destructive.has(definition.id)) return null;
  return { id: definition.id, context };
}

export function installShortcutDispatcher(settings: AppSettings) {
  const handle = (event: KeyboardEvent) => {
    const resolved = resolveShortcut(event, settings);
    if (!resolved) return;
    event.preventDefault();
    event.stopPropagation();
    void commandBus.execute(resolved.id, resolved.context);
  };
  window.addEventListener('keydown', handle, true);
  return () => window.removeEventListener('keydown', handle, true);
}
