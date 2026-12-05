import { cloneElement, isValidElement, useId, useState, useSyncExternalStore, type ReactElement, type ReactNode } from 'react';
import { Button, Input, Scrollbar, Switch } from 'animal-island-ui';
import { Cloud, Files, Keyboard, Palette, Pencil } from 'lucide-react';
import { motion } from 'motion/react';
import './SettingsView.css';
import { AnimatedSelect } from './AnimatedSelect';
import { ShortcutSettings } from './ShortcutSettings';
import { getSyncSettings, type AppSettings, type AppearanceSettings, type EditorSettings, type FileSettings, type SyncMode, type SyncSettings } from '../settings/model';
import { getThemeRegistryVersion, listThemes, subscribeThemeRegistry } from '../themes';
import type { Vault } from '../types';

type SettingsSection = 'editor' | 'files' | 'appearance' | 'shortcuts' | 'sync';
type ConnectionState = { status: 'idle' | 'testing' | 'success' | 'error'; message: string };

const sections = [
  { key: 'editor' as const, label: '编辑器', icon: <Pencil size={18} /> },
  { key: 'files' as const, label: '文件与链接', icon: <Files size={18} /> },
  { key: 'appearance' as const, label: '外观', icon: <Palette size={18} /> },
  { key: 'shortcuts' as const, label: '快捷键', icon: <Keyboard size={18} /> },
  { key: 'sync' as const, label: '同步', icon: <Cloud size={18} /> },
];

function SettingRow({ title, description, children }: { title: string; description?: string; children: ReactNode }) {
  const titleId = `setting-${useId().replace(/:/g, '')}`;
  const control = isValidElement(children)
    ? cloneElement(children as ReactElement<Record<string, unknown>>, { 'aria-labelledby': titleId })
    : children;
  return (
    <div className="setting-row">
      <div className="setting-copy">
        <div className="setting-title" id={titleId}>{title}</div>
        {description ? <div className="setting-description">{description}</div> : null}
      </div>
      <div className="setting-control">{control}</div>
    </div>
  );
}

function SectionHeading({ title, description }: { title: string; description: string }) {
  return <div className="settings-section-heading"><h2>{title}</h2><p>{description}</p></div>;
}

interface SettingsViewProps {
  settings: AppSettings;
  onChange: (settings: AppSettings) => void;
  vaults: Vault[];
  onAttachTeam: (vaultId: string) => void;
}

export function SettingsView({ settings, onChange, vaults, onAttachTeam }: SettingsViewProps) {
  const [section, setSection] = useState<SettingsSection>('editor');
  const [syncVaultId, setSyncVaultId] = useState(vaults[0]?.id ?? '');
  const [connection, setConnection] = useState<Record<string, ConnectionState>>({});
  useSyncExternalStore(subscribeThemeRegistry, getThemeRegistryVersion);
  const themeOptions = listThemes().map((theme) => ({ key: theme.id, label: theme.label }));
  const syncVault = vaults.find((vault) => vault.id === syncVaultId) ?? vaults[0];
  const sync = syncVault ? getSyncSettings(settings, syncVault.id, syncVault.type === 'team') : null;
  const connectionState = syncVault ? connection[syncVault.id] ?? { status: 'idle' as const, message: '' } : null;

  function updateEditor(patch: Partial<EditorSettings>) {
    onChange({ ...settings, editor: { ...settings.editor, ...patch } });
  }
  function updateFiles(patch: Partial<FileSettings>) {
    onChange({ ...settings, files: { ...settings.files, ...patch } });
  }
  function updateAppearance(patch: Partial<AppearanceSettings>) {
    onChange({ ...settings, appearance: { ...settings.appearance, ...patch } });
  }
  function updateSync(patch: Partial<SyncSettings>) {
    if (!syncVault || !sync) return;
    onChange({
      ...settings,
      sync: { ...settings.sync, [syncVault.id]: { ...sync, ...patch } },
    });
  }
  function updateSyncMode(mode: SyncMode) {
    if (!syncVault) return;
    updateSync({ mode });
    if (mode === 'teamServer') onAttachTeam(syncVault.id);
  }
  function setConnectionState(vaultId: string, state: ConnectionState) {
    setConnection((current) => ({ ...current, [vaultId]: state }));
  }

  function testConnection() {
    if (!syncVault || !sync || !connectionState) return;
    if (sync.mode === 'teamServer' && !sync.teamId.trim()) {
      setConnectionState(syncVault.id, { status: 'error', message: '团队同步需要填写团队标识。' });
      return;
    }
    const url = sync.serverUrl.trim();
    if (!URL.canParse(url)) {
      setConnectionState(syncVault.id, { status: 'error', message: '请输入完整的 WebSocket 地址。' });
      return;
    }
    const protocol = new URL(url).protocol;
    if (protocol !== 'ws:' && protocol !== 'wss:') {
      setConnectionState(syncVault.id, { status: 'error', message: '地址需要使用 ws:// 或 wss://。' });
      return;
    }
    if (sync.requireTls && protocol !== 'wss:') {
      setConnectionState(syncVault.id, { status: 'error', message: '当前设置要求使用 wss:// 加密连接。' });
      return;
    }
    setConnectionState(syncVault.id, { status: 'testing', message: '正在连接服务器……' });
    const socket = new WebSocket(url);
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.close();
      setConnectionState(syncVault.id, { status: 'error', message: '连接超时，请检查地址和服务器状态。' });
    }, 6000);
    socket.onopen = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      setConnectionState(syncVault.id, { status: 'success', message: '服务器可以完成 WebSocket 连接。' });
      socket.close();
    };
    socket.onerror = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.close();
      setConnectionState(syncVault.id, { status: 'error', message: '无法连接服务器，请检查地址、加密配置和网络。' });
    };
  }

  return (
    <div className="settings-layout">
      <div className="settings-nav" role="tablist" aria-label="设置分类" aria-orientation="vertical">
        {sections.map((item, index) => (
          <div
            key={item.key}
            id={`settings-tab-${item.key}`}
            className={`settings-nav-item${section === item.key ? ' is-active' : ''}`}
            role="tab"
            aria-selected={section === item.key}
            aria-controls={`settings-panel-${item.key}`}
            tabIndex={section === item.key ? 0 : -1}
            onClick={() => setSection(item.key)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                setSection(item.key);
              }
              if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                event.preventDefault();
                const nextIndex = (index + (event.key === 'ArrowDown' ? 1 : -1) + sections.length) % sections.length;
                setSection(sections[nextIndex].key);
                const target = event.currentTarget.parentElement?.children[nextIndex] as HTMLElement | undefined;
                target?.focus();
              }
            }}
          >
            {item.icon}<span>{item.label}</span>
          </div>
        ))}
      </div>
      <Scrollbar className="settings-scroll" height="100%" thumbColor="var(--animal-primary-color-active)" thumbSize={9}>
        <SettingsContent key={section} section={section}>
          {section === 'editor' ? (
            <>
              <SectionHeading title="编辑器" description="调整输入、排版和 Markdown 编辑行为。" />
              <SettingRow title="编辑模式" description="实时预览会在光标离开语法区域后隐藏标记。">
                <AnimatedSelect value={settings.editor.mode} onChange={(mode) => updateEditor({ mode: mode as EditorSettings['mode'] })} options={[{ key: 'live', label: '实时预览' }, { key: 'source', label: '源码模式' }]} aria-label="编辑模式" />
              </SettingRow>
              <SettingRow title="显示行号"><Switch checked={settings.editor.lineNumbers} onChange={(lineNumbers) => updateEditor({ lineNumbers })} /></SettingRow>
              <SettingRow title="自动换行" description="让长段落保持在编辑区域宽度内。"><Switch checked={settings.editor.wordWrap} onChange={(wordWrap) => updateEditor({ wordWrap })} /></SettingRow>
              <SettingRow title="显示缩进参考线"><Switch checked={settings.editor.indentationGuides} onChange={(indentationGuides) => updateEditor({ indentationGuides })} /></SettingRow>
              <SettingRow title="正文字体大小">
                <AnimatedSelect value={String(settings.editor.fontSize)} onChange={(size) => updateEditor({ fontSize: Number(size) })} options={[14, 16, 18, 20].map((size) => ({ key: String(size), label: `${size} 像素` }))} aria-label="正文字体大小" />
              </SettingRow>
              <SettingRow title="制表符宽度">
                <AnimatedSelect value={String(settings.editor.tabSize)} onChange={(size) => updateEditor({ tabSize: Number(size) })} options={[2, 4, 8].map((size) => ({ key: String(size), label: `${size} 个空格` }))} aria-label="制表符宽度" />
              </SettingRow>
              <SettingRow title="使用 Tab 缩进" description="关闭后使用空格完成缩进。"><Switch checked={settings.editor.useTabs} onChange={(useTabs) => updateEditor({ useTabs })} /></SettingRow>
              <SettingRow title="拼写检查"><Switch checked={settings.editor.spellcheck} onChange={(spellcheck) => updateEditor({ spellcheck })} /></SettingRow>
              <SettingRow title="自动闭合括号" description="输入括号和引号时自动补全。"><Switch checked={settings.editor.autoCloseBrackets} onChange={(autoCloseBrackets) => updateEditor({ autoCloseBrackets })} /></SettingRow>
              <SettingRow title="智能列表" description="换行时继续列表，重复换行时结束列表。"><Switch checked={settings.editor.smartLists} onChange={(smartLists) => updateEditor({ smartLists })} /></SettingRow>
            </>
          ) : null}
          {section === 'files' ? (
            <>
              <SectionHeading title="文件与链接" description="设置笔记位置、链接行为和删除确认。" />
              <SettingRow title="新建笔记的位置">
                <AnimatedSelect value={settings.files.newNoteLocation} onChange={(newNoteLocation) => updateFiles({ newNoteLocation: newNoteLocation as FileSettings['newNoteLocation'] })} options={[{ key: 'current', label: '当前目录' }, { key: 'root', label: '仓库根目录' }]} aria-label="新建笔记的位置" />
              </SettingRow>
              <SettingRow title="使用 Wiki 链接" description="工具条和链接插入使用 [[笔记名称]] 格式。"><Switch checked={settings.files.useWikiLinks} onChange={(useWikiLinks) => updateFiles({ useWikiLinks })} /></SettingRow>
              <SettingRow title="重命名时更新内部链接" description="使用 Markdown 语法树定位引用并保留标题与显示名称。"><Switch checked={settings.files.updateLinksOnRename} onChange={(updateLinksOnRename) => updateFiles({ updateLinksOnRename })} /></SettingRow>
              <SettingRow title="删除前确认"><Switch checked={settings.files.confirmDelete} onChange={(confirmDelete) => updateFiles({ confirmDelete })} /></SettingRow>
              <SettingRow title="显示所有类型文件" description="关闭后，目录树只显示笔记与目录。"><Switch checked={settings.files.showAllFiles} onChange={(showAllFiles) => updateFiles({ showAllFiles })} /></SettingRow>
            </>
          ) : null}
          {section === 'appearance' ? (
            <>
              <SectionHeading title="外观" description="调整主题、信息密度、背景与动效。" />
              <SettingRow title="基础颜色">
                <AnimatedSelect value={settings.appearance.theme} onChange={(theme) => updateAppearance({ theme: theme as AppearanceSettings['theme'] })} options={[{ key: 'system', label: '跟随系统' }, { key: 'light', label: '浅色' }, { key: 'dark', label: '深色' }]} aria-label="基础颜色" />
              </SettingRow>
              <SettingRow title="主题">
                <AnimatedSelect value={settings.appearance.accent} onChange={(accent) => updateAppearance({ accent })} options={themeOptions} aria-label="主题" />
              </SettingRow>
              <SettingRow title="界面密度">
                <AnimatedSelect value={settings.appearance.density} onChange={(density) => updateAppearance({ density: density as AppearanceSettings['density'] })} options={[{ key: 'comfortable', label: '舒适' }, { key: 'compact', label: '紧凑' }]} aria-label="界面密度" />
              </SettingRow>
              <SettingRow title="显示页内标题"><Switch checked={settings.appearance.showPageTitle} onChange={(showPageTitle) => updateAppearance({ showPageTitle })} /></SettingRow>
              <SettingRow title="显示快捷功能栏"><Switch checked={settings.appearance.showQuickRail} onChange={(showQuickRail) => updateAppearance({ showQuickRail })} /></SettingRow>
              <SettingRow title="显示笔记信息栏"><Switch checked={settings.appearance.showRightPanel} onChange={(showRightPanel) => updateAppearance({ showRightPanel })} /></SettingRow>
              <SettingRow title="显示双层点阵背景"><Switch checked={settings.appearance.backgroundPattern} onChange={(backgroundPattern) => updateAppearance({ backgroundPattern })} disabled={settings.appearance.lowPowerMode} /></SettingRow>
              <SettingRow title="动态效果">
                <AnimatedSelect value={settings.appearance.motion} onChange={(motion) => updateAppearance({ motion: motion as AppearanceSettings['motion'] })} options={[{ key: 'system', label: '跟随系统' }, { key: 'full', label: '完整动效' }, { key: 'reduced', label: '减少动态效果' }]} aria-label="动态效果" disabled={settings.appearance.lowPowerMode} />
              </SettingRow>
              <SettingRow title="低负载模式" description="暂停装饰背景和非必要动画，延长后台分析间隔。"><Switch checked={settings.appearance.lowPowerMode} onChange={(lowPowerMode) => updateAppearance({ lowPowerMode })} /></SettingRow>
            </>
          ) : null}
          {section === 'shortcuts' ? (
            <>
              <SectionHeading title="快捷键" description="查看、录制和恢复应用命令绑定。" />
              <ShortcutSettings settings={settings} onChange={onChange} />
            </>
          ) : null}
          {section === 'sync' && syncVault && sync && connectionState ? (
            <>
              <SectionHeading title="同步" description="每个 Vault 独立保存服务器和设备配置。" />
              <SettingRow title="当前仓库">
                <AnimatedSelect value={syncVault.id} onChange={setSyncVaultId} options={vaults.map((vault) => ({ key: vault.id, label: vault.name }))} aria-label="同步仓库" />
              </SettingRow>
              <SettingRow title="同步方式">
                <AnimatedSelect
                  value={sync.mode}
                  onChange={(mode) => updateSyncMode(mode as SyncSettings['mode'])}
                  options={syncVault.type === 'personal' ? [{ key: 'localOnly', label: '仅这台设备' }, { key: 'personalServer', label: '个人服务器' }, { key: 'teamServer', label: '团队服务器' }] : [{ key: 'localOnly', label: '仅这台设备（保留团队身份）' }, { key: 'teamServer', label: '团队服务器' }]}
                  aria-label="同步方式"
                />
              </SettingRow>
              <SettingRow title="服务器地址" description="例如 wss://notes.example.com/sync">
                <Input value={sync.serverUrl} onChange={(event) => updateSync({ serverUrl: event.target.value })} placeholder="wss://notes.example.com/sync" disabled={sync.mode === 'localOnly'} />
              </SettingRow>
              {sync.mode === 'teamServer' ? <SettingRow title="团队标识" description="团队身份独立保存，离线或暂停同步不会清除。"><Input value={sync.teamId} onChange={(event) => updateSync({ teamId: event.target.value })} placeholder="团队 UUID" /></SettingRow> : null}
              <SettingRow title="设备名称"><Input value={sync.deviceName} onChange={(event) => updateSync({ deviceName: event.target.value })} disabled={sync.mode === 'localOnly'} /></SettingRow>
              <SettingRow title="仅使用加密连接"><Switch checked={sync.requireTls} onChange={(requireTls) => updateSync({ requireTls })} disabled={sync.mode === 'localOnly'} /></SettingRow>
              <div className="sync-test-panel">
                <div>
                  <strong>{sync.mode === 'localOnly' ? '当前内容仅保存在这台设备' : '检查服务器连接'}</strong>
                  <p>连接测试只确认服务器能否完成 WebSocket 握手，不会修改笔记内容。</p>
                </div>
                <Button type="primary" loading={connectionState.status === 'testing'} disabled={sync.mode === 'localOnly' || !sync.serverUrl.trim()} onClick={testConnection}>测试连接</Button>
              </div>
              {connectionState.message ? <div className={`sync-test-result is-${connectionState.status}`} role="status">{connectionState.message}</div> : null}
            </>
          ) : null}
        </SettingsContent>
      </Scrollbar>
    </div>
  );
}

function SettingsContent({ section, children }: { section: SettingsSection; children: ReactNode }) {
  return (
    <motion.div
      className="settings-content"
      id={`settings-panel-${section}`}
      role="tabpanel"
      aria-labelledby={`settings-tab-${section}`}
      initial={{ opacity: 0, y: 5 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.2 }}
    >
      {children}
    </motion.div>
  );
}
