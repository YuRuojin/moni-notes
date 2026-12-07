import { readText as readNativeClipboard, writeText as writeNativeClipboard } from '@tauri-apps/plugin-clipboard-manager';
import type { CommandContext, CommandId } from '../commands/registry';

export async function copyText(text: string) {
  await writeNativeClipboard(text);
}

export async function clipboardText() {
  return readNativeClipboard();
}

/** 上下文菜单、快捷键录制与输入框文本命令在启动器和工作区中的行为相同。返回命令是否属于这一组。 */
export function isCommonCommand(commandId: CommandId) {
  return commandId === 'contextMenu.open' || commandId.startsWith('shortcut.') || commandId.startsWith('input.');
}

/** 这一组的可用状态；输入框命令需要存在目标输入框，复制与剪切需要存在选区。 */
export function canRunCommonCommand(commandId: CommandId, context: CommandContext): boolean {
  if (!commandId.startsWith('input.')) return true;
  const input = context.input;
  if (!input) return false;
  if (commandId === 'input.cut' || commandId === 'input.copy') {
    return (input.selectionEnd ?? 0) > (input.selectionStart ?? 0);
  }
  return true;
}

export async function runCommonCommand(commandId: CommandId, context: CommandContext): Promise<void> {
  if (commandId === 'contextMenu.open') {
    window.dispatchEvent(new CustomEvent('moni:context-menu', { detail: { ...context, element: context.element ?? document.activeElement } }));
    return;
  }
  if (commandId.startsWith('shortcut.')) {
    window.dispatchEvent(new CustomEvent('moni:shortcut-command', { detail: { commandId, targetCommandId: context.commandId } }));
    return;
  }
  const input = context.input;
  if (!input) throw new Error('输入框目标不存在。');
  const start = input.selectionStart ?? 0;
  const end = input.selectionEnd ?? start;
  if (commandId === 'input.copy') {
    await copyText(input.value.slice(start, end));
  } else if (commandId === 'input.cut') {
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
}
