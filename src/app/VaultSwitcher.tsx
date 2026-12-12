import * as Popover from '@radix-ui/react-popover';
import { useEffect, useMemo, useState } from 'react';
import { Button, Input, NoData } from 'animal-island-ui';
import { ChevronDown, ExternalLink, FolderOpen, ListChecks, MapPin, Plus, Search } from 'lucide-react';
import dayjs from 'dayjs';
import { showNotice } from '../lib/notify';
import { failureMessage, vaultApi } from '../lib/vaultApi';
import { isMobilePlatform } from '../lib/platform';
import { useApp } from './AppContext';
import { availabilityLabel, vaultTypeIcon } from './VaultDialogs';
import type { VaultRecord } from '../types';

interface VaultSwitcherProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 正在切换或打开仓库时为 true，面板中的操作暂时不可用。 */
  switching: boolean;
  onSwitch: (record: VaultRecord) => Promise<void>;
  onNewWindow: (vaultId: string) => Promise<void>;
  onCreate: () => void;
  onOpenLocal: () => Promise<void>;
  onManage: () => void;
  onRelocate: (record: VaultRecord) => Promise<void>;
}

export function VaultSwitcher({ open, onOpenChange, switching, onSwitch, onNewWindow, onCreate, onOpenLocal, onManage, onRelocate }: VaultSwitcherProps) {
  const { session, active } = useApp();
  const [filter, setFilter] = useState('');
  const currentId = active?.vault.id ?? null;
  const mobile = isMobilePlatform();

  useEffect(() => {
    if (!open) setFilter('');
  }, [open]);

  // 面板打开时重新探测最近仓库：上一次探测之后恢复的仓库可以立即切换，失败的仓库显示具体原因
  useEffect(() => {
    if (!open) return;
    void vaultApi.refreshAvailability().catch((error: unknown) => showNotice(`无法刷新仓库状态：${failureMessage(error)}`, 'error'));
  }, [open]);

  const records = useMemo(() => {
    const keyword = filter.trim().toLocaleLowerCase();
    if (!keyword) return session.recentVaults;
    return session.recentVaults.filter((record) => record.name.toLocaleLowerCase().includes(keyword) || record.rootPath.toLocaleLowerCase().includes(keyword));
  }, [session.recentVaults, filter]);

  return (
    <Popover.Root open={open} onOpenChange={onOpenChange}>
      <Popover.Trigger asChild>
        <button
          type="button"
          className={`vault-switcher-button${open ? ' is-open' : ''}`}
          aria-label="切换仓库"
          title={active ? active.vault.rootPath : '切换仓库'}
          data-menu-context="vault-menu"
          data-vault-id={currentId ?? undefined}
        >
          <span className="vault-switcher-mark"><img src="/moni-notes.png" alt="" /></span>
          <span className="vault-switcher-name">{active?.vault.name ?? '仓库'}</span>
          <ChevronDown size={16} className="vault-switcher-chevron" />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          className="vault-switcher-panel"
          data-slot="popover"
          sideOffset={8}
          align="start"
          collisionPadding={10}
          data-shortcut-scope="launcher"
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            document.getElementById('vault-switcher-filter')?.focus();
          }}
        >
          <div className="vault-switcher-filter">
            <Input
              id="vault-switcher-filter"
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
              onClear={() => setFilter('')}
              prefix={<Search size={16} />}
              placeholder="按名称或路径筛选"
              aria-label="按名称或路径筛选仓库"
              allowClear
            />
          </div>
          <div className="vault-switcher-list">
            {records.length === 0 ? (
              <NoData size="small" variant="search" icon={<Search size={34} />} title={session.recentVaults.length ? '没有匹配的仓库' : '还没有最近仓库'} description={session.recentVaults.length ? filter : '新建仓库或打开本地文件夹后，它们会出现在这里。'} />
            ) : records.map((record) => {
              const available = record.availability === 'available';
              const isCurrent = record.id === currentId;
              return (
                <div
                  key={record.id}
                  className={`vault-switcher-row${isCurrent ? ' is-current' : ''}`}
                  role="button"
                  tabIndex={available && !isCurrent && !switching ? 0 : -1}
                  aria-disabled={!available || isCurrent || switching}
                  aria-current={isCurrent ? 'true' : undefined}
                  data-menu-context="recent-vault"
                  data-vault-id={record.id}
                  onClick={() => {
                    if (!available || isCurrent || switching) return;
                    void onSwitch(record);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      if (!available || isCurrent || switching) return;
                      void onSwitch(record);
                    }
                  }}
                >
                  <span className={`manage-icon is-${record.type}`}>{vaultTypeIcon(record)}</span>
                  <span className="manage-copy">
                    <strong>
                      {record.name}
                      {isCurrent ? <span className="manage-tag">当前仓库</span> : null}
                    </strong>
                    <span className="vault-switcher-path" title={record.rootPath}>{record.rootPath}</span>
                    <span className={`vault-switcher-state${available ? '' : ' is-issue'}`}>
                      {available ? `${dayjs(record.lastOpenedAt).format('MM-DD HH:mm')} 打开过` : availabilityLabel(record)}
                    </span>
                  </span>
                  <span className="manage-actions">
                    {available && !isCurrent && !mobile ? (
                      <Button type="text" size="small" icon={<ExternalLink size={16} />} aria-label={`在新窗口打开 ${record.name}`} title="在新窗口打开" disabled={switching} onClick={(event) => { event.stopPropagation(); void onNewWindow(record.id); }} />
                    ) : null}
                    {record.availability === 'missing' ? (
                      <Button size="small" icon={<MapPin size={16} />} disabled={switching} onClick={(event) => { event.stopPropagation(); void onRelocate(record); }}>重新定位</Button>
                    ) : null}
                  </span>
                </div>
              );
            })}
          </div>
          <div className="vault-switcher-footer">
            <Button type="text" size="small" icon={<Plus size={16} />} disabled={switching} onClick={onCreate}>新建仓库</Button>
            <Button type="text" size="small" icon={<FolderOpen size={16} />} disabled={switching} onClick={() => void onOpenLocal()}>打开本地仓库</Button>
            <Button type="text" size="small" icon={<ListChecks size={16} />} disabled={switching} onClick={onManage}>管理最近仓库</Button>
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
