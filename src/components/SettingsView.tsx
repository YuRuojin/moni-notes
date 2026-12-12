import { cloneElement, isValidElement, useEffect, useId, useState, useSyncExternalStore, type ReactElement, type ReactNode } from 'react';
import { Button, Input, Scrollbar, Switch } from 'animal-island-ui';
import { Bot, Cloud, Database, Files, Keyboard, Loader2, Palette, Pencil, Puzzle } from 'lucide-react';
import dayjs from 'dayjs';
import { motion } from 'motion/react';
import './SettingsView.css';
import { AnimatedSelect } from './AnimatedSelect';
import { ShortcutSettings } from './ShortcutSettings';
import { useApp } from '../app/AppContext';
import { motionInitial, motionTransition } from '../app/motion';
import { syncBadge } from '../app/SyncBadge';
import { PluginSettings } from '../plugins/PluginSettings';
import { pluginHost } from '../plugins/host';
import { PluginView } from '../plugins/PluginView';
import { McpSettings } from './McpSettings';
import { clearLegacyPrototype, readLegacyPrototype } from '../lib/legacyPrototype';
import { showNotice } from '../lib/notify';
import { failureMessage, onSyncChanged, vaultApi } from '../lib/vaultApi';
import { isBackgroundPatternEnabled, type AppearanceSettings, type EditorSettings, type FileSettings, type SettingsSection } from '../settings/model';
import { getThemeRegistryVersion, listThemes, subscribeThemeRegistry } from '../themes';
import type { SyncMode, SyncPolicy, SyncProfile, SyncState, Vault } from '../types';

type TestState = { status: 'idle' | 'testing' | 'success' | 'error'; message: string };

const sections = [
  { key: 'editor' as const, label: '编辑器', icon: <Pencil size={18} /> },
  { key: 'files' as const, label: '文件与链接', icon: <Files size={18} /> },
  { key: 'appearance' as const, label: '外观', icon: <Palette size={18} /> },
  { key: 'shortcuts' as const, label: '快捷键', icon: <Keyboard size={18} /> },
  { key: 'plugins' as const, label: '插件', icon: <Puzzle size={18} /> },
  { key: 'agent' as const, label: '智能体接入', icon: <Bot size={18} /> },
  { key: 'data' as const, label: '数据', icon: <Database size={18} /> },
  { key: 'sync' as const, label: '同步', icon: <Cloud size={18} /> },
];

function SettingRow({ title, description, children }: { title: string; description?: ReactNode; children: ReactNode }) {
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

function SettingsContent({ section, children }: { section: SettingsSection; children: ReactNode }) {
  const { motionDisabled } = useApp();
  return (
    <motion.div
      className="settings-content"
      id={`settings-panel-${section}`}
      role="tabpanel"
      aria-labelledby={`settings-tab-${section}`}
      initial={motionInitial(motionDisabled, { opacity: 0, y: 5 })}
      animate={{ opacity: 1, y: 0 }}
      transition={motionTransition(motionDisabled, { duration: 0.2 })}
    >
      {children}
    </motion.div>
  );
}

function DataSection() {
  const { session, refreshSession, legacyAvailable, setLegacyAvailable, openMigration } = useApp();
  const [confirmClear, setConfirmClear] = useState(false);
  const [clearing, setClearing] = useState(false);
  const targets = Object.values(session.legacyTargets);

  async function clearPrototype() {
    setClearing(true);
    try {
      const prototype = readLegacyPrototype();
      await clearLegacyPrototype(prototype);
      await vaultApi.forgetLegacy(prototype.vaults.map((vault) => vault.id));
      setLegacyAvailable(false);
      setConfirmClear(false);
      showNotice('原型数据已经清除，本地仓库中的内容保持不变。');
      await refreshSession();
    } catch (error) {
      showNotice(`原型数据无法清除：${failureMessage(error)}`, 'error');
    } finally {
      setClearing(false);
    }
  }

  return (
    <>
      <SectionHeading title="数据" description="原型数据迁移、仓库记录与设备会话。" />
      <SettingRow
        title="迁移原型数据"
        description={legacyAvailable
          ? '检测到浏览器原型留下的笔记，可以把它们导出为真实的本地仓库。迁移完成后原型数据仍然保留。'
          : '没有检测到可以迁移的原型数据。'}
      >
        <Button type="primary" disabled={!legacyAvailable} onClick={openMigration}>打开迁移向导</Button>
      </SettingRow>
      {targets.length ? (
        <div className="settings-block">
          <strong>已经迁移的原型仓库</strong>
          {targets.map((target) => (
            <div className="settings-target-row" key={target.legacyVaultId}>
              <span title={target.rootPath}>{target.rootPath}</span>
              <span>
                {dayjs(target.migratedAt).format('YYYY-MM-DD HH:mm')}
                {target.report ? ` · ${target.report.written + target.report.skipped} 篇` : ''}
                {target.report?.unresolvedAttachments.length ? ` · ${target.report.unresolvedAttachments.length} 处附件引用找不到文件` : ''}
              </span>
            </div>
          ))}
        </div>
      ) : null}
      <SettingRow title="清除原型数据" description="删除浏览器原型留下的工作区记录与正文存储，已经迁移到本地仓库的内容不受影响。这项操作与迁移分开执行，并且需要单独确认。">
        {confirmClear ? (
          <div className="setting-inline">
            <span className="setting-inline-note">清除后无法恢复，确认清除？</span>
            <Button disabled={clearing} onClick={() => setConfirmClear(false)}>取消</Button>
            <Button type="primary" danger disabled={clearing} aria-busy={clearing} icon={clearing ? <Loader2 size={16} className="moni-spinner" aria-hidden /> : undefined} onClick={() => void clearPrototype()}>确认清除</Button>
          </div>
        ) : (
          <Button danger disabled={!legacyAvailable} onClick={() => setConfirmClear(true)}>清除原型数据</Button>
        )}
      </SettingRow>
      <SettingRow title="设备会话" description="最近仓库、各仓库的界面会话与设置保存在这台设备上；正文与附件保存在各个仓库目录中。">
        <span className="setting-value">{session.recentVaults.length} 个最近仓库 · 格式版本 {session.version}</span>
      </SettingRow>
    </>
  );
}

function SyncSection({ vault }: { vault: Vault }) {
  const { refreshSession } = useApp();
  const [profile, setProfile] = useState<SyncProfile | null>(null);
  const [draft, setDraft] = useState<SyncProfile | null>(null);
  const [state, setState] = useState<SyncState | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState('');
  const [test, setTest] = useState<TestState>({ status: 'idle', message: '' });
  const vaultId = vault.id;
  useSyncExternalStore(pluginHost.subscribe, pluginHost.getRuntimeVersion);
  const providers = pluginHost.listSyncProviders();

  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | undefined;
    setLoading(true);
    setError('');
    void onSyncChanged((next) => {
      if (active && next.vaultId === vaultId) setState(next);
    }).then((stop) => {
      if (active) unlisten = stop;
      else stop();
    });
    void vaultApi.syncProfile(vaultId)
      .then((view) => {
        if (!active) return;
        setProfile(view.profile);
        setDraft(view.profile);
        setState(view.state);
      })
      .catch((reason: unknown) => {
        if (active) setError(failureMessage(reason));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
      unlisten?.();
    };
  }, [vaultId]);

  function updateDraft(patch: Partial<SyncProfile>) {
    setDraft((current) => {
      if (!current) throw new Error('同步配置尚未读取完成。');
      return { ...current, ...patch };
    });
  }

  /** 保存同步配置。团队同步会同时把仓库标记为团队仓库，界面随后刷新仓库类型与最近列表。 */
  async function save(next: SyncProfile) {
    setSaving(true);
    setError('');
    try {
      const state = await vaultApi.saveSyncProfile(vaultId, next);
      const reloaded = await vaultApi.syncProfile(vaultId);
      setProfile(reloaded.profile);
      setDraft(reloaded.profile);
      setState(state);
      // 团队同步会把仓库标记为团队仓库，最近列表随之刷新
      await refreshSession();
      showNotice('同步设置已经保存。');
    } catch (reason) {
      setError(failureMessage(reason));
    } finally {
      setSaving(false);
    }
  }

  async function syncNow() {
    setSyncing(true);
    setError('');
    try {
      setState(await vaultApi.syncNow(vaultId));
    } catch (reason) {
      setError(failureMessage(reason));
    } finally {
      setSyncing(false);
    }
  }

  async function testConnection() {
    if (!draft) return;
    if (draft.mode === 'plugin') {
      setTest({ status: 'testing', message: '正在运行插件连接测试……' });
      try {
        await pluginHost.testSyncProvider(draft.providerId, vaultId);
        setTest({ status: 'success', message: '插件连接测试通过。' });
      } catch (reason) {
        setTest({ status: 'error', message: failureMessage(reason) });
      }
      return;
    }
    if (draft.mode === 'webDav') {
      setTest({ status: 'testing', message: '正在读取 WebDAV 目录……' });
      try {
        await vaultApi.testSyncConnection(vaultId, draft);
        setTest({ status: 'success', message: 'WebDAV 目录可以访问。' });
      } catch (reason) {
        setTest({ status: 'error', message: failureMessage(reason) });
      }
      return;
    }
    const url = draft.serverUrl.trim();
    const protocol = URL.canParse(url) ? new URL(url).protocol : '';
    if (protocol !== 'ws:' && protocol !== 'wss:') {
      setTest({ status: 'error', message: '请输入以 ws:// 或 wss:// 开头的完整 WebSocket 地址。' });
      return;
    }
    if (draft.requireTls && protocol !== 'wss:') {
      setTest({ status: 'error', message: '当前设置要求使用 wss:// 加密连接。' });
      return;
    }
    setTest({ status: 'testing', message: '正在连接服务器……' });
    const socket = new WebSocket(url);
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.close();
      setTest({ status: 'error', message: '连接超时，请检查地址和服务器状态。' });
    }, 6000);
    socket.onopen = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      setTest({ status: 'success', message: '服务器可以完成 WebSocket 连接。' });
      socket.close();
    };
    socket.onerror = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.close();
      setTest({ status: 'error', message: '无法连接服务器，请检查地址、加密配置和网络。' });
    };
  }

  if (loading) return <SectionHeading title="同步" description="正在读取这个仓库的同步配置。" />;
  if (!profile || !draft || !state) {
    return (
      <>
        <SectionHeading title="同步" description="每个仓库独立保存服务器与设备配置。" />
        <div className="sync-test-result is-error" role="alert">{error}</div>
      </>
    );
  }
  const network = draft.mode !== 'localOnly';
  const badge = syncBadge(state);
  const modeOptions = [
    ...(vault.type === 'team'
      ? [{ key: 'localOnly', label: '仅这台设备（保留团队身份）' }, { key: 'teamServer', label: '团队服务器' }]
      : [{ key: 'localOnly', label: '仅这台设备' }, { key: 'personalServer', label: '个人服务器' }, { key: 'teamServer', label: '团队服务器' }, { key: 'webDav', label: 'WebDAV' }]),
    ...providers.map((provider) => ({ key: provider.id, label: provider.provider.label })),
  ];
  const selectedProvider = providers.find((provider) => provider.id === draft.providerId);
  const providerView = selectedProvider?.plugin.manifest.views.find((view) => view.id === selectedProvider.provider.settingsView);
  const serverMode = draft.mode === 'personalServer' || draft.mode === 'teamServer';
  const dirty = JSON.stringify(draft) !== JSON.stringify(profile);
  const policyText = draft.policy === 'background' ? '后台同步：仓库没有打开时也由这台设备的后台任务处理。' : '仅在打开时同步：仓库关闭后暂停，下次打开时继续。';

  return (
    <>
      <SectionHeading title="同步" description={`「${vault.name}」的同步配置保存在仓库自己的 .moninote 目录中。`} />
      <div className="sync-state-card" data-tone={badge.tone}>
        <div>
          <strong>{badge.label}</strong>
          <p>
            {policyText}
            {state.lastSyncedAt ? ` 最近一次同步完成于 ${dayjs(state.lastSyncedAt).format('MM-DD HH:mm')}。` : ' 这个仓库还没有完成过同步。'}
          </p>
          {state.lastError ? <p className="sync-state-error">{state.lastError}</p> : null}
        </div>
        <Button icon={syncing ? <Loader2 size={16} className="moni-spinner" aria-hidden /> : <Cloud size={16} />} disabled={syncing || !network || state.paused} aria-busy={syncing} onClick={() => void syncNow()}>立即同步</Button>
      </div>
      <SettingRow title="同步方式" description={vault.type !== 'team' && draft.mode === 'teamServer' ? '保存后这个仓库会被标记为团队仓库。' : undefined}>
        <AnimatedSelect
          value={draft.mode === 'plugin' ? draft.providerId : draft.mode}
          onChange={(value) => updateDraft(value.startsWith('plugin:')
            ? { mode: 'plugin', providerId: value }
            : { mode: value as SyncMode, providerId: '' })}
          options={modeOptions}
          aria-label="同步方式"
        />
      </SettingRow>
      <SettingRow title="同步时机">
        <AnimatedSelect
          value={draft.policy}
          onChange={(policy) => updateDraft({ policy: policy as SyncPolicy })}
          options={[{ key: 'background', label: '后台同步' }, { key: 'whenOpen', label: '仅在打开时同步' }]}
          aria-label="同步时机"
          disabled={saving || !network}
        />
      </SettingRow>
      <SettingRow title="暂停同步" description="暂停期间保留服务器配置与待同步内容，恢复后继续发送。">
        <Switch checked={draft.paused} disabled={saving || !network} onChange={(paused) => updateDraft({ paused })} />
      </SettingRow>
      {serverMode || draft.mode === 'webDav' ? (
        <SettingRow title={draft.mode === 'webDav' ? 'WebDAV 地址' : '服务器地址'}>
          <Input value={draft.serverUrl} onChange={(event) => updateDraft({ serverUrl: event.target.value })} placeholder={draft.mode === 'webDav' ? 'https://notes.example.com/dav/' : 'wss://notes.example.com/sync'} />
        </SettingRow>
      ) : null}
      {serverMode ? (
        <SettingRow title="配对码" description="留空保存会沿用当前凭据。">
          <Input type="password" autoComplete="off" value={draft.token} onChange={(event) => updateDraft({ token: event.target.value })} placeholder="服务器配对码" />
        </SettingRow>
      ) : null}
      {draft.mode === 'webDav' ? (
        <>
          <SettingRow title="用户名"><Input autoComplete="username" value={draft.username} onChange={(event) => updateDraft({ username: event.target.value })} placeholder="可选" /></SettingRow>
          <SettingRow title="密码或应用令牌" description="留空保存会沿用当前凭据。"><Input type="password" autoComplete="current-password" value={draft.token} onChange={(event) => updateDraft({ token: event.target.value })} placeholder="可选" /></SettingRow>
        </>
      ) : null}
      {draft.mode === 'teamServer' ? <SettingRow title="团队标识" description="团队身份保存在仓库中。"><Input value={draft.teamId} onChange={(event) => updateDraft({ teamId: event.target.value })} placeholder="团队标识" /></SettingRow> : null}
      {serverMode ? <SettingRow title="设备名称"><Input value={draft.deviceName} onChange={(event) => updateDraft({ deviceName: event.target.value })} placeholder="例如：书房电脑" /></SettingRow> : null}
      {serverMode || draft.mode === 'webDav' ? <SettingRow title="仅使用加密连接"><Switch checked={draft.requireTls} onChange={(requireTls) => updateDraft({ requireTls })} /></SettingRow> : null}
      {selectedProvider && providerView ? (
        <PluginView pluginId={selectedProvider.plugin.manifest.id} viewId={providerView.id} title={providerView.title} />
      ) : null}
      {error ? <div className="sync-test-result is-error" role="alert">{error}</div> : null}
      <div className="sync-actions">
        <Button disabled={!network || (draft.mode === 'plugin' ? !draft.providerId : !draft.serverUrl.trim())} onClick={() => void testConnection()}>测试连接</Button>
        <Button type="primary" disabled={saving || !dirty} aria-busy={saving} icon={saving ? <Loader2 size={16} className="moni-spinner" aria-hidden /> : undefined} onClick={() => void save(draft)}>保存同步设置</Button>
      </div>
      <p className="settings-note">{!network ? '当前内容只保存在这台设备。' : serverMode ? '连接测试只验证 WebSocket 握手，不发送笔记。' : draft.mode === 'webDav' ? '连接测试只读取远端目录。' : '插件测试由当前提供者执行。'}{dirty ? ' 修改后需要保存才会生效。' : ''}</p>
      {test.message ? <div className={`sync-test-result is-${test.status}`} role="status">{test.message}</div> : null}
    </>
  );
}

interface SettingsViewProps {
  /** 当前仓库；启动器中没有活动仓库时为空。 */
  vault: Vault | null;
}

export function SettingsView({ vault }: SettingsViewProps) {
  const { settings, updateSettings, settingsOpen, settingsSection, accent } = useApp();
  const [section, setSection] = useState<SettingsSection>(settingsSection ?? 'editor');
  useSyncExternalStore(subscribeThemeRegistry, getThemeRegistryVersion);
  const themeOptions = listThemes().map((theme) => ({ key: theme.id, label: theme.label }));

  useEffect(() => {
    if (settingsOpen && settingsSection) setSection(settingsSection);
  }, [settingsOpen, settingsSection]);

  function updateEditor(patch: Partial<EditorSettings>) {
    updateSettings((current) => ({ ...current, editor: { ...current.editor, ...patch } }));
  }
  function updateFiles(patch: Partial<FileSettings>) {
    updateSettings((current) => ({ ...current, files: { ...current.files, ...patch } }));
  }
  function updateAppearance(patch: Partial<AppearanceSettings>) {
    updateSettings((current) => ({ ...current, appearance: { ...current.appearance, ...patch } }));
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
        <SettingsContent section={section}>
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
                <AnimatedSelect value={accent} onChange={(accent) => updateAppearance({ accent })} options={themeOptions} aria-label="主题" />
              </SettingRow>
              <SettingRow title="界面密度">
                <AnimatedSelect value={settings.appearance.density} onChange={(density) => updateAppearance({ density: density as AppearanceSettings['density'] })} options={[{ key: 'comfortable', label: '舒适' }, { key: 'compact', label: '紧凑' }]} aria-label="界面密度" />
              </SettingRow>
              <SettingRow title="显示页内标题"><Switch checked={settings.appearance.showPageTitle} onChange={(showPageTitle) => updateAppearance({ showPageTitle })} /></SettingRow>
              <SettingRow title="显示标签页"><Switch checked={settings.appearance.showDocumentTabs} onChange={(showDocumentTabs) => updateAppearance({ showDocumentTabs })} /></SettingRow>
              <SettingRow title="显示快捷功能栏"><Switch checked={settings.appearance.showQuickRail} onChange={(showQuickRail) => updateAppearance({ showQuickRail })} /></SettingRow>
              <SettingRow title="显示笔记信息栏"><Switch checked={settings.appearance.showRightPanel} onChange={(showRightPanel) => updateAppearance({ showRightPanel })} /></SettingRow>
              <SettingRow title="显示协作成员" description="仅在团队仓库中有其他参与者时显示，成员条位于笔记信息栏上方。">
                <Switch checked={vault?.type === 'team' && settings.appearance.showCollaborators} onChange={(showCollaborators) => updateAppearance({ showCollaborators })} disabled={vault?.type !== 'team'} />
              </SettingRow>
              <SettingRow title="显示双层点阵背景" description="按主题分别保存；简约玻璃与粉黛玻璃默认关闭。">
                <Switch
                  checked={isBackgroundPatternEnabled(settings.appearance, accent)}
                  onChange={(enabled) => updateAppearance({ backgroundPattern: { ...settings.appearance.backgroundPattern, [accent]: enabled } })}
                  disabled={settings.appearance.lowPowerMode}
                />
              </SettingRow>
              <SettingRow title="动态效果" description="减少动态效果会关闭界面过渡动画，开屏界面保持静态的品牌与文字。">
                <AnimatedSelect value={settings.appearance.motion} onChange={(motion) => updateAppearance({ motion: motion as AppearanceSettings['motion'] })} options={[{ key: 'system', label: '跟随系统' }, { key: 'full', label: '完整动效' }, { key: 'reduced', label: '减少动态效果' }]} aria-label="动态效果" disabled={settings.appearance.lowPowerMode} />
              </SettingRow>
              <SettingRow title="低负载模式" description="暂停装饰背景和非必要动画，延长后台分析间隔。"><Switch checked={settings.appearance.lowPowerMode} onChange={(lowPowerMode) => updateAppearance({ lowPowerMode })} /></SettingRow>
            </>
          ) : null}
          {section === 'shortcuts' ? (
            <>
              <SectionHeading title="快捷键" description="查看、录制和恢复应用命令绑定。" />
              <ShortcutSettings settings={settings} onChange={(next) => updateSettings(() => next)} />
            </>
          ) : null}
          {section === 'plugins' ? (
            <>
              <SectionHeading title="插件" description="导入目录或 ZIP 插件，管理启用状态与卸载。插件权限和扩展内容以清单为准。" />
              <PluginSettings />
            </>
          ) : null}
          {section === 'agent' ? (
            <>
              <SectionHeading title="智能体接入" description="通过 MCP 让外部智能体读写获得授权的笔记。" />
              <McpSettings />
            </>
          ) : null}
          {section === 'data' ? <DataSection /> : null}
          {section === 'sync' ? (
            vault ? <SyncSection vault={vault} /> : (
              <>
                <SectionHeading title="同步" description="每个仓库独立保存服务器与设备配置。" />
                <p className="settings-note">同步设置属于单个仓库。打开一个仓库后，可以在这里设置它的服务器、同步时机与暂停状态。</p>
              </>
            )
          ) : null}
        </SettingsContent>
      </Scrollbar>
    </div>
  );
}
