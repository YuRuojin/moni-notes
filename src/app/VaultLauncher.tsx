// 组件库样式最先加载，界面自己的样式全部在它之后生效
import 'animal-island-ui/style';
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { Button, Input, NoData } from 'animal-island-ui';
import { revealItemInDir } from '@tauri-apps/plugin-opener';
import dayjs from 'dayjs';
import { Database, ExternalLink, FolderOpen, FolderPlus, ListChecks, MapPin, Plus, Search, Settings, X } from 'lucide-react';
import { AppTooltip as Tooltip } from '../components/AppTooltip';
import { WindowControls } from '../components/WindowControls';
import type { CommandContext, CommandId } from '../commands/registry';
import { failureMessage, onSyncChanged, vaultApi } from '../lib/vaultApi';
import { showNotice } from '../lib/notify';
import { isMobilePlatform } from '../lib/platform';
import { ContextMenuProvider } from '../components/ContextMenu';
import { useApp } from './AppContext';
import { canRunCommonCommand, isCommonCommand, runCommonCommand } from './commonCommands';
import { Notifier } from './Notifier';
import { SurfaceDialogs } from './SurfaceDialogs';
import { syncBadge } from './SyncBadge';
import { availabilityLabel, useVaultActions, vaultTypeIcon } from './VaultDialogs';
import type { LauncherNotice, SyncState, VaultRecord } from '../types';
import '../styles.css';
import '../themes.css';
import './app.css';

interface NoticeBarProps {
  notice: LauncherNotice;
  record: VaultRecord | null;
  onRetry: (record: VaultRecord) => void;
  onRelocate: (record: VaultRecord) => void;
  onRemove: (record: VaultRecord) => void;
  onDismiss: () => void;
}

function NoticeBar({ notice, record, onRetry, onRelocate, onRemove, onDismiss }: NoticeBarProps) {
  const missing = record?.availability === 'missing';
  return (
    <div className="launcher-notice" role="alert">
      <span className="launcher-notice-copy">
        <strong>上次打开的仓库无法恢复</strong>
        <span>{notice.message}</span>
        {record ? <span className="launcher-notice-path">{record.rootPath}</span> : null}
      </span>
      <span className="launcher-notice-actions">
        {record && missing ? <Button size="small" icon={<MapPin size={16} />} onClick={() => onRelocate(record)}>重新定位</Button> : null}
        {record && !missing ? <Button size="small" onClick={() => onRetry(record)}>重试</Button> : null}
        {record ? <Button size="small" onClick={() => onRemove(record)}>移除最近记录</Button> : null}
        <Button type="text" size="small" icon={<X size={16} />} aria-label="关闭提示" onClick={onDismiss} />
      </span>
    </div>
  );
}

export default function VaultLauncher() {
  const { session, settings, refreshSession, launcherNotice, clearLauncherNotice, ready, registerRuntime, legacyAvailable, openMigration, openSettings, adopt } = useApp();
  const [filter, setFilter] = useState('');
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [syncStates, setSyncStates] = useState<Record<string, SyncState>>({});
  const [version, setVersion] = useState('');
  const [dismissed, setDismissed] = useState<LauncherNotice | null>(null);
  const mobile = isMobilePlatform();

  const actions = useVaultActions({
    onOpened: (opened) => adopt(opened.active),
    onChanged: () => refreshSession(),
  });
  const { openRecord } = actions;

  useEffect(() => {
    ready();
  }, [ready]);

  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | undefined;
    // 启动器每次出现都重新探测最近仓库，上一次探测之后变化的可用状态随之更新
    void vaultApi.refreshAvailability().catch((error: unknown) => showNotice(`无法刷新仓库状态：${failureMessage(error)}`, 'error'));
    // 启动器中的同步状态来自内存概览，不打开任何仓库
    const timer = window.setTimeout(() => {
      void vaultApi.syncOverview().then((states) => {
        if (active) setSyncStates(Object.fromEntries(states.map((state) => [state.vaultId, state])));
      });
    }, 150);
    void onSyncChanged((state) => {
      if (active) setSyncStates((current) => ({ ...current, [state.vaultId]: state }));
    }).then((stop) => {
      if (active) unlisten = stop;
      else stop();
    });
    void vaultApi.nativeInfo().then((info) => {
      if (active) setVersion(info.version);
    });
    return () => {
      active = false;
      window.clearTimeout(timer);
      unlisten?.();
    };
  }, [session.recentVaults.length]);

  const recordOf = (vaultId: string | undefined) => (vaultId ? session.recentVaults.find((record) => record.id === vaultId) ?? null : null);

  const switchTo = useCallback(async (record: VaultRecord) => {
    setOpeningId(record.id);
    try {
      await openRecord(record);
    } finally {
      setOpeningId(null);
    }
  }, [openRecord]);

  const handlers = {
    async execute(id: CommandId, context: CommandContext): Promise<void> {
      if (isCommonCommand(id)) return runCommonCommand(id, context);
      const record = recordOf(context.vaultId);
      const target = () => {
        if (!record) throw new Error('最近列表中没有这个仓库。');
        return record;
      };
      switch (id) {
        case 'workspace.switchVault':
        case 'vault.switcher':
          document.getElementById('launcher-filter')?.focus();
          return;
        case 'workspace.openVault':
          return actions.openLocal();
        case 'workspace.openNewWindow':
          return actions.openInNewWindow(context.vaultId ?? null);
        case 'vault.create':
          return actions.openCreate();
        case 'vault.open':
          return switchTo(target());
        case 'vault.reveal':
          await revealItemInDir(target().rootPath);
          return;
        case 'vault.relocate':
          return actions.relocate(target());
        case 'vault.copy':
          actions.requestCopy(target());
          return;
        case 'vault.removeRecent':
          return actions.removeRecent(target());
        case 'vault.settings':
          openSettings();
          return;
        default:
          throw new Error(`启动器中没有这个命令：${id}`);
      }
    },
    canExecute(id: CommandId, context: CommandContext): boolean {
      if (mobile && (id === 'workspace.openNewWindow' || id === 'vault.reveal')) return false;
      if (isCommonCommand(id)) return canRunCommonCommand(id, context);
      const record = recordOf(context.vaultId);
      const available = record?.availability === 'available';
      switch (id) {
        case 'workspace.switchVault':
        case 'vault.switcher':
        case 'workspace.openVault':
        case 'vault.create':
        case 'vault.settings':
          return true;
        case 'workspace.openNewWindow':
          return !mobile && (!context.vaultId || available);
        case 'vault.open':
          return Boolean(record) && !openingId;
        case 'vault.reveal':
        case 'vault.copy':
          return available && !openingId;
        case 'vault.relocate':
          return record?.availability === 'missing' && !openingId;
        case 'vault.removeRecent':
          return record ? !Object.values(session.windowVaults).includes(record.id) : false;
        default:
          return false;
      }
    },
    isVisible(id: CommandId, context: CommandContext): boolean {
      if (mobile && (id === 'workspace.openNewWindow' || id === 'vault.reveal')) return false;
      const record = recordOf(context.vaultId);
      switch (id) {
        case 'workspace.openNewWindow':
          return !mobile && (!context.vaultId || record?.availability === 'available');
        case 'vault.reveal':
        case 'vault.copy':
        case 'vault.open':
          return record?.availability === 'available';
        case 'vault.relocate':
          return record?.availability === 'missing';
        case 'vault.removeRecent':
          return record ? !Object.values(session.windowVaults).includes(record.id) : false;
        default:
          return true;
      }
    },
    activateTarget(context: CommandContext) {
      const element = context.vaultId ? document.querySelector<HTMLElement>(`[data-launcher-vault="${CSS.escape(context.vaultId)}"]`) : null;
      (element ?? document.getElementById('launcher-filter'))?.focus();
    },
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

  const records = useMemo(() => {
    const keyword = filter.trim().toLocaleLowerCase();
    if (!keyword) return session.recentVaults;
    return session.recentVaults.filter((record) => record.name.toLocaleLowerCase().includes(keyword) || record.rootPath.toLocaleLowerCase().includes(keyword));
  }, [session.recentVaults, filter]);

  const notice = launcherNotice && dismissed !== launcherNotice ? launcherNotice : null;
  const openIds = Object.values(session.windowVaults);
  const syncText = (record: VaultRecord) => {
    const state = syncStates[record.id];
    return state && state.mode !== 'localOnly' ? syncBadge(state).label : '';
  };

  return (
    <ContextMenuProvider settings={settings}>
      <Notifier />
      <SurfaceDialogs vault={null} />
      {actions.dialogs(session)}
      <div className="launcher-shell" data-shortcut-scope="launcher" data-tauri-drag-region="">
        <div className="launcher-corner">
          <Tooltip title="设置" placement="bottom"><Button type="text" size="small" className="topbar-icon-button" icon={<Settings size={20} />} aria-label="设置" onClick={() => openSettings()} /></Tooltip>
          <WindowControls />
        </div>
        <main className="launcher-card">
          <header className="launcher-brand">
            <span className="launcher-mark"><img src="/moni-notes.png" alt="Moni Notes 图标" width={88} height={88} /></span>
            <h1>moni<span>notes</span></h1>
            <p>笔记保存在你自己的文件夹里，每个窗口专注一个仓库。</p>
          </header>
          {notice ? (
            <NoticeBar
              notice={notice}
              record={recordOf(notice.vaultId ?? undefined)}
              onRetry={(record) => void switchTo(record)}
              onRelocate={(record) => void actions.relocate(record)}
              onRemove={(record) => void actions.removeRecent(record)}
              onDismiss={() => {
                setDismissed(notice);
                clearLauncherNotice();
              }}
            />
          ) : null}
          <section className="launcher-actions" aria-label="开始使用">
            <Button type="primary" icon={<FolderPlus size={18} />} onClick={actions.openCreate}>新建仓库</Button>
            <Button icon={<FolderOpen size={18} />} onClick={() => void actions.openLocal()}>打开本地仓库</Button>
            {legacyAvailable ? <Button icon={<Database size={18} />} onClick={openMigration}>迁移原型数据</Button> : null}
            <Button type="text" icon={<ListChecks size={16} />} onClick={actions.openManage}>管理最近仓库</Button>
          </section>
          <section className="launcher-recent" aria-label="最近打开的仓库">
            <div className="launcher-recent-head">
              <h2>最近打开</h2>
              <Input
                id="launcher-filter"
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
                onClear={() => setFilter('')}
                onKeyDown={(event) => {
                  const first = records[0];
                  if (event.key === 'Enter' && first && first.availability === 'available' && !openingId) void switchTo(first);
                }}
                prefix={<Search size={16} />}
                placeholder="按名称或路径筛选"
                aria-label="按名称或路径筛选最近仓库"
                allowClear
              />
            </div>
            {records.length === 0 ? (
              <NoData
                size="small"
                variant={session.recentVaults.length ? 'search' : 'simple'}
                icon={<Search size={38} />}
                title={session.recentVaults.length ? '没有匹配的仓库' : '还没有最近仓库'}
                description={session.recentVaults.length ? `没有名称或路径包含“${filter.trim()}”的仓库。` : '新建一个仓库，或者打开一个已经存放笔记的本地文件夹。'}
              />
            ) : (
              <div className="launcher-list">
                {records.map((record, index) => {
                  const available = record.availability === 'available';
                  const opening = openingId === record.id;
                  const sync = syncText(record);
                  return (
                    <div
                      key={record.id}
                      className={`launcher-vault${available ? '' : ' is-unavailable'}`}
                      // 列表条目错峰入场：序号只影响出现动画的延迟，条数很多时封顶，避免最后一条等待过久
                      style={{ '--moni-stagger': Math.min(index, 8) } as CSSProperties}
                      role="button"
                      tabIndex={available && !openingId ? 0 : -1}
                      aria-disabled={Boolean(openingId)}
                      data-launcher-vault={record.id}
                      data-menu-context="recent-vault"
                      data-vault-id={record.id}
                      onClick={() => {
                        // 不可用的仓库也可以点击：预检会重新探测，恢复之后直接打开，仍然失败时显示原因
                        if (!openingId) void switchTo(record);
                      }}
                      onKeyDown={(event) => {
                        if ((event.key === 'Enter' || event.key === ' ') && available && !openingId) {
                          event.preventDefault();
                          void switchTo(record);
                        }
                      }}
                    >
                      <span className={`manage-icon is-${record.type}`}>{vaultTypeIcon(record)}</span>
                      <span className="manage-copy">
                        <strong>
                          {record.name}
                          {record.id === session.lastActiveVaultId ? <span className="manage-tag">上次打开</span> : null}
                          {openIds.includes(record.id) ? <span className="manage-tag">已在窗口中打开</span> : null}
                        </strong>
                        <span className="launcher-vault-path" title={record.rootPath}>{record.rootPath}</span>
                        <span className={`launcher-vault-state${available ? '' : ' is-issue'}`}>
                          {available
                            ? `${dayjs(record.lastOpenedAt).format('YYYY-MM-DD HH:mm')} 打开过${sync ? ` · ${sync}` : ''}`
                            : availabilityLabel(record)}
                        </span>
                      </span>
                      <span className="manage-actions">
                        {opening ? <span className="launcher-opening">正在打开</span> : null}
                        {available && !mobile ? (
                          <Tooltip title="在新窗口打开" placement="bottom">
                            <Button type="text" size="small" icon={<ExternalLink size={16} />} aria-label={`在新窗口打开 ${record.name}`} disabled={Boolean(openingId)} onClick={(event) => { event.stopPropagation(); void actions.openInNewWindow(record.id); }} />
                          </Tooltip>
                        ) : null}
                        {record.availability === 'missing' ? (
                          <Button size="small" icon={<MapPin size={16} />} disabled={Boolean(openingId)} onClick={(event) => { event.stopPropagation(); void actions.relocate(record); }}>重新定位</Button>
                        ) : null}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </main>
        <footer className="launcher-footer">
          <span>Moni Notes {version}</span>
          <span>按名称或路径筛选最近仓库，回车打开第一个结果</span>
          {mobile ? null : <Button type="text" size="small" icon={<Plus size={16} />} onClick={() => void actions.openInNewWindow(null)}>新建窗口</Button>}
        </footer>
      </div>
    </ContextMenuProvider>
  );
}
