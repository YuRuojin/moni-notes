import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { Button, Input } from 'animal-island-ui';
import { Keyboard, RotateCcw, Search, X } from 'lucide-react';
import { bindingsFor, commandBus, getCommandsVersion, listCommandDefinitions, subscribeCommands, fixedTextShortcuts, type CommandId } from '../commands/registry';
import { findBindingConflict, normalizeKeyEvent, validateBinding } from '../commands/shortcuts';
import type { AppSettings } from '../settings/model';
import './ShortcutSettings.css';

interface Recording {
  id: CommandId;
  index: number;
}

interface PendingConflict {
  recording: Recording;
  binding: string;
  conflictId: CommandId;
}

export function ShortcutSettings({ settings, onChange }: { settings: AppSettings; onChange: (settings: AppSettings) => void }) {
  const [query, setQuery] = useState('');
  const [recording, setRecording] = useState<Recording | null>(null);
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState<PendingConflict | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);

  const commandsVersion = useSyncExternalStore(subscribeCommands, getCommandsVersion);
  const commands = useMemo(() => listCommandDefinitions().filter((definition) => {
    if (!definition.editable || definition.id.startsWith('shortcut.')) return false;
    const normalized = query.trim().toLocaleLowerCase();
    return !normalized || definition.label.toLocaleLowerCase().includes(normalized) || definition.id.toLocaleLowerCase().includes(normalized) || bindingsFor(settings, definition.id).some((binding) => binding.toLocaleLowerCase().includes(normalized));
  }), [query, settings, commandsVersion]);

  useEffect(() => {
    const handle = (event: Event) => {
      const detail = (event as CustomEvent<{ commandId: string; targetCommandId?: string }>).detail;
      if (detail.commandId === 'shortcut.cancel') setRecording(null);
      if (detail.commandId === 'shortcut.clear' && recording) clearBinding(recording);
      if (detail.commandId === 'shortcut.reset' && detail.targetCommandId) resetBinding(detail.targetCommandId as CommandId);
    };
    window.addEventListener('moni:shortcut-command', handle);
    return () => window.removeEventListener('moni:shortcut-command', handle);
  });

  function updateBindings(bindings: Record<string, string[]>) {
    onChange({ ...settings, shortcuts: { bindings, updatedAt: new Date().toISOString() } });
  }

  function clearBinding(target: Recording) {
    const bindings = { ...settings.shortcuts.bindings };
    const current = [...bindingsFor(settings, target.id)];
    if (target.index === 0 && current[1]) {
      current[0] = current[1];
      current.pop();
    } else if (target.index === 0) {
      current.length = 0;
    } else {
      current.splice(target.index, 1);
    }
    bindings[target.id] = current;
    updateBindings(bindings);
    setRecording(null);
    setError('');
  }

  function applyBinding(target: Recording, binding: string, replaceConflict = false) {
    const bindings = { ...settings.shortcuts.bindings };
    if (replaceConflict && conflict) {
      const other = commandBus.getDefinition(conflict.conflictId);
      bindings[other.id] = bindingsFor(settings, other.id).filter((value) => value !== binding);
    }
    const current = [...bindingsFor(settings, target.id)];
    current[target.index] = binding;
    bindings[target.id] = current.filter(Boolean);
    updateBindings(bindings);
    setRecording(null);
    setConflict(null);
    setError('');
  }

  function resetBinding(id: CommandId) {
    const bindings = { ...settings.shortcuts.bindings };
    delete bindings[id];
    updateBindings(bindings);
    setRecording(null);
    setConflict(null);
  }

  function recordKey(event: React.KeyboardEvent, target: Recording) {
    event.preventDefault();
    event.stopPropagation();
    if (event.key === 'Escape') {
      setRecording(null);
      setError('');
      return;
    }
    if (event.key === 'Backspace' || event.key === 'Delete') {
      clearBinding(target);
      return;
    }
    const binding = normalizeKeyEvent(event.nativeEvent);
    if (!binding) return;
    const validation = validateBinding(binding);
    if (validation) {
      setError(validation);
      return;
    }
    const found = findBindingConflict(settings, target.id, binding);
    if (found) {
      setConflict({ recording: target, binding, conflictId: found.id });
      return;
    }
    applyBinding(target, binding);
  }

  return (
    <div className="shortcut-settings">
      <div className="shortcut-settings-intro">
        <div><Keyboard size={20} /><strong>按设备保存快捷键</strong></div>
        <p>文本编辑基础键保持固定，应用命令可以设置主绑定和备用绑定。</p>
      </div>
      <Input value={query} onChange={(event) => setQuery(event.target.value)} prefix={<Search size={16} />} placeholder="搜索命令或按键" allowClear onClear={() => setQuery('')} aria-label="搜索快捷键" />
      <div className="shortcut-fixed-panel">
        <strong>文本编辑基础键</strong>
        <div>{fixedTextShortcuts.map((item) => <span key={item.label}>{item.label}<kbd>{item.keys}</kbd></span>)}</div>
      </div>
      {error ? <div className="shortcut-error" role="alert">{error}</div> : null}
      {conflict ? (
        <div className="shortcut-conflict" role="alert">
          <strong>快捷键已被「{commandBus.getDefinition(conflict.conflictId).label}」使用</strong>
          <p>继续后，该命令的 {conflict.binding} 绑定将被清除。</p>
          <div><Button onClick={() => setConflict(null)}>取消</Button><Button type="primary" onClick={() => applyBinding(conflict.recording, conflict.binding, true)}>仍然分配</Button></div>
        </div>
      ) : null}
      <div className="shortcut-command-list">
        {commands.map((definition) => {
          const bindings = bindingsFor(settings, definition.id);
          return (
            <div className="shortcut-command-row" key={definition.id}>
              <div className="shortcut-command-copy"><strong>{definition.label}</strong><span>{definition.id} · {definition.scopes.join(' / ')}</span></div>
              <div className="shortcut-binding-controls">
                {[0, 1].map((index) => {
                  const active = recording?.id === definition.id && recording.index === index;
                  if (index === 1 && !bindings[0] && !active) return null;
                  return (
                    <button
                      type="button"
                      className={`shortcut-binding${active ? ' is-recording' : ''}`}
                      key={index}
                      data-menu-context="shortcut-recorder"
                      data-shortcut-recording={active ? 'true' : 'false'}
                      data-command-id={definition.id}
                      onClick={() => { setRecording({ id: definition.id, index }); setError(''); setConflict(null); }}
                      onKeyDown={(event) => { if (active) recordKey(event, { id: definition.id, index }); }}
                      aria-label={`${definition.label}${index === 0 ? '主绑定' : '备用绑定'}`}
                    >
                      {active ? '请按下快捷键' : bindings[index] ?? '添加绑定'}
                    </button>
                  );
                })}
                <Button type="text" size="small" icon={<RotateCcw size={16} />} aria-label={`恢复${definition.label}默认绑定`} onClick={() => resetBinding(definition.id)} />
              </div>
            </div>
          );
        })}
      </div>
      <div className="shortcut-reset-all">
        {confirmReset ? <><span>确认清除全部自定义绑定？</span><Button onClick={() => setConfirmReset(false)}>取消</Button><Button type="primary" danger onClick={() => { updateBindings({}); setConfirmReset(false); }}>恢复全部默认</Button></> : <Button icon={<X size={16} />} onClick={() => setConfirmReset(true)}>恢复全部默认</Button>}
      </div>
    </div>
  );
}
