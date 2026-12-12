import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Button, Input, NoData, Switch } from 'animal-island-ui';
import { open as selectDirectory } from '@tauri-apps/plugin-dialog';
import { Copy, ExternalLink, FolderOpen, Leaf, Loader2, MapPin, Users, X } from 'lucide-react';
import { AppDialog } from '../components/AppDialog';
import { showNotice } from '../lib/notify';
import { failureMessage, vaultApi } from '../lib/vaultApi';
import { showOpenDirPicker, type PickedDirectory } from '@vnidrop/tauri-plugin-fs';
import { persistPickerUriPermission } from '@vnidrop/tauri-plugin-fs/android';
import { remove as removeLocalEntry } from '@tauri-apps/plugin-fs';
import { flushMobileExternal, importMobileExternal, importMobileExternalInto, linkMobileExternal, mobileExternalLink } from '../lib/mobileVaults';
import { currentPlatform, isMobilePlatform } from '../lib/platform';
import { useApp } from './AppContext';
import type { DeviceSession, OpenedVault, VaultAvailability, VaultInspection, VaultRecord } from '../types';

export const availabilityText: Record<VaultAvailability, string> = {
  available: '可用',
  permissionRequired: '需要访问授权',
  missing: '目录不存在',
  invalid: '仓库不可用',
};

/** 仓库可用状态的说明文字：有具体原因时写在状态之后 */
export function availabilityLabel(record: Pick<VaultRecord, 'availability' | 'message'>) {
  const text = availabilityText[record.availability];
  return record.message ? `${text}：${record.message}` : text;
}

const LAST_PARENT_KEY = 'moni-notes.lastVaultParent.v1';

function lastVaultParent() {
  return localStorage.getItem(LAST_PARENT_KEY) ?? '';
}

function rememberVaultParent(parent: string) {
  localStorage.setItem(LAST_PARENT_KEY, parent);
}

export function vaultTypeIcon(record: Pick<VaultRecord, 'type'>) {
  return record.type === 'team' ? <Users size={18} /> : <Leaf size={18} />;
}

export function joinDisplayPath(parent: string, name: string) {
  const separator = parent.includes('/') && !parent.includes('\\') ? '/' : '\\';
  return parent.replace(/[\\/]+$/, '') + separator + name;
}

function parentOf(rootPath: string) {
  return rootPath.replace(/[\\/][^\\/]+$/, '');
}

async function pickDesktopDirectory(title: string) {
  const selected = await selectDirectory({ directory: true, multiple: false, title });
  return typeof selected === 'string' ? selected : null;
}

async function pickDirectory(title: string): Promise<PickedDirectory | null> {
  if (isMobilePlatform()) {
    const selected = await showOpenDirPicker();
    if (selected && currentPlatform() === 'android' && typeof selected !== 'string' && 'documentTopTreeUri' in selected) await persistPickerUriPermission(selected);
    return selected;
  }
  return pickDesktopDirectory(title);
}

function ParentPicker({ value, onChange, disabled }: { value: string; onChange: (value: string) => void; disabled?: boolean }) {
  return (
    <Button
      className="vault-path-button"
      disabled={disabled}
      icon={<FolderOpen size={16} />}
      onClick={() => {
        void pickDesktopDirectory('选择仓库所在的父目录')
          .then((picked) => {
            if (picked) onChange(picked);
          })
          .catch((error: unknown) => showNotice(failureMessage(error), 'error'));
      }}
    >
      {value || '选择父目录'}
    </Button>
  );
}

export function CreateVaultDialog({ open, busy, error, onClose, onSubmit }: {
  open: boolean;
  busy: boolean;
  error: string;
  onClose: () => void;
  onSubmit: (parent: string, name: string, guide: boolean) => Promise<void>;
}) {
  const [name, setName] = useState('');
  const [parent, setParent] = useState(lastVaultParent);
  const [guide, setGuide] = useState(true);
  const ready = Boolean(parent && name.trim());

  useEffect(() => {
    if (!open) return;
    setName('');
    setGuide(true);
    if (!isMobilePlatform()) {
      setParent(lastVaultParent());
      return;
    }
    let current = true;
    void vaultApi.mobileWorkspaceHome().then((home) => {
      if (current) setParent(home);
    }).catch((reason: unknown) => showNotice(failureMessage(reason), 'error'));
    return () => { current = false; };
  }, [open]);

  return (
    <AppDialog
      open={open}
      title="新建仓库"
      description="在选定的位置创建仓库目录与 .moninote 内部状态，目标目录必须不存在或为空。"
      onClose={() => {
        if (!busy) onClose();
      }}
      footer={(
        <>
          <Button disabled={busy} onClick={onClose}>取消</Button>
          <Button type="primary" disabled={busy || !ready} aria-busy={busy} icon={busy ? <Loader2 size={16} className="moni-spinner" aria-hidden /> : undefined} onClick={() => void onSubmit(parent, name.trim(), guide)}>创建并打开</Button>
        </>
      )}
    >
      <div className="dialog-form">
        <label htmlFor="create-vault-name">仓库名称</label>
        <Input
          id="create-vault-name"
          autoFocus
          value={name}
          onChange={(event) => setName(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && ready && !busy) void onSubmit(parent, name.trim(), guide);
          }}
          placeholder="例如：我的笔记"
          status={error ? 'error' : undefined}
        />
        {isMobilePlatform() ? (
          <p className="dialog-description">仓库将保存在应用私有工作区，可以通过系统目录选择器打开已有的外部仓库。</p>
        ) : (
          <>
            <label>位置</label>
            <ParentPicker value={parent} onChange={setParent} disabled={busy} />
            <p className="dialog-description">
              {ready ? `将创建 ${joinDisplayPath(parent, name.trim())}。` : '选择一个父目录并填写名称，仓库会创建在父目录下面。'}
            </p>
          </>
        )}
        <div className="vault-field-row">
          <span className="vault-field-copy">
            <strong>创建新手指南</strong>
            <small>写入欢迎笔记、阅读角落与项目手记，可以随时删除。</small>
          </span>
          <Switch aria-label="创建新手指南" checked={guide} onChange={setGuide} disabled={busy} />
        </div>
        {error ? <div className="dialog-error" role="alert">{error}</div> : null}
      </div>
    </AppDialog>
  );
}

export function ConfirmInitializeDialog({ inspection, busy, error, onClose, onConfirm }: {
  inspection: VaultInspection | null;
  busy: boolean;
  error: string;
  onClose: () => void;
  onConfirm: () => Promise<void>;
}) {
  return (
    <AppDialog
      open={inspection !== null}
      title="初始化为仓库"
      description="只为这个文件夹添加 .moninote 内部状态，已有的 Markdown 与附件保持原内容，也不会写入新手指南。"
      onClose={() => {
        if (!busy) onClose();
      }}
      footer={(
        <>
          <Button disabled={busy} onClick={onClose}>取消</Button>
          <Button type="primary" disabled={busy} aria-busy={busy} icon={busy ? <Loader2 size={16} className="moni-spinner" aria-hidden /> : undefined} onClick={() => void onConfirm()}>初始化并打开</Button>
        </>
      )}
    >
      <div className="dialog-form">
        <strong className="vault-target-path">{inspection?.rootPath}</strong>
        {error ? <div className="dialog-error" role="alert">{error}</div> : null}
      </div>
    </AppDialog>
  );
}

export function CopyVaultDialog({ source, busy, error, onClose, onSubmit }: {
  source: VaultRecord | null;
  busy: boolean;
  error: string;
  onClose: () => void;
  onSubmit: (parent: string, name: string) => Promise<void>;
}) {
  const [name, setName] = useState('');
  const [parent, setParent] = useState(lastVaultParent);

  useEffect(() => {
    if (!source) return;
    setName(`${source.name} 副本`);
    if (!isMobilePlatform()) {
      setParent(lastVaultParent());
      return;
    }
    let current = true;
    void vaultApi.mobileWorkspaceHome().then((home) => {
      if (current) setParent(home);
    }).catch((reason: unknown) => showNotice(failureMessage(reason), 'error'));
    return () => { current = false; };
  }, [source]);

  const ready = Boolean(source && parent && name.trim());
  return (
    <AppDialog
      open={source !== null}
      title="复制仓库"
      description="副本拥有新的仓库与文档身份，不带入团队关联与同步配置。"
      onClose={() => {
        if (!busy) onClose();
      }}
      footer={(
        <>
          <Button disabled={busy} onClick={onClose}>取消</Button>
          <Button type="primary" disabled={busy || !ready} aria-busy={busy} icon={busy ? <Loader2 size={16} className="moni-spinner" aria-hidden /> : undefined} onClick={() => void onSubmit(parent, name.trim())}>创建副本</Button>
        </>
      )}
    >
      <div className="dialog-form">
        <label htmlFor="copy-vault-name">副本名称</label>
        <Input
          id="copy-vault-name"
          autoFocus
          value={name}
          onChange={(event) => setName(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && ready && !busy) void onSubmit(parent, name.trim());
          }}
          placeholder="例如：我的笔记 副本"
          status={error ? 'error' : undefined}
        />
        {isMobilePlatform() ? (
          <p className="dialog-description">副本将保存在应用私有工作区，并使用新的仓库与文档身份。</p>
        ) : (
          <>
            <label>位置</label>
            <ParentPicker value={parent} onChange={setParent} disabled={busy} />
            <p className="dialog-description">
              {ready && source ? `将创建 ${joinDisplayPath(parent, name.trim())}。` : '选择副本所在的父目录。'}
            </p>
          </>
        )}
        {error ? <div className="dialog-error" role="alert">{error}</div> : null}
      </div>
    </AppDialog>
  );
}

function ManageRow({ record, isOpen, onOpenInWindow, onRelocate, onCopy, onRemove }: {
  record: VaultRecord;
  isOpen: boolean;
  onOpenInWindow: (record: VaultRecord) => void;
  onRelocate: (record: VaultRecord) => void;
  onCopy: (record: VaultRecord) => void;
  onRemove: (record: VaultRecord) => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const mobile = isMobilePlatform();
  const available = record.availability === 'available';
  return (
    <div className="manage-row">
      <span className={`manage-icon is-${record.type}`}>{vaultTypeIcon(record)}</span>
      <div className="manage-copy">
        <strong>
          {record.name}
          {isOpen ? <span className="manage-tag">已在窗口中打开</span> : null}
        </strong>
        <span title={record.rootPath}>{record.rootPath}</span>
        {available ? null : <span className="manage-issue">{availabilityLabel(record)}</span>}
      </div>
      <div className="manage-actions">
        {available && !mobile ? <Button size="small" icon={<ExternalLink size={16} />} onClick={() => onOpenInWindow(record)}>在新窗口打开</Button> : null}
        {record.availability === 'missing' ? <Button size="small" icon={<MapPin size={16} />} onClick={() => onRelocate(record)}>重新定位</Button> : null}
        {available ? <Button size="small" icon={<Copy size={16} />} onClick={() => onCopy(record)}>复制</Button> : null}
        {confirming ? (
          <>
            <Button size="small" onClick={() => setConfirming(false)}>取消</Button>
            <Button size="small" danger onClick={() => onRemove(record)}>确认移除记录</Button>
          </>
        ) : (
          <Button size="small" icon={<X size={16} />} disabled={isOpen} onClick={() => setConfirming(true)}>移除最近记录</Button>
        )}
      </div>
    </div>
  );
}

export function ManageVaultsDialog({ open, session, onClose, onOpenInWindow, onRelocate, onCopy, onRemove }: {
  open: boolean;
  session: DeviceSession;
  onClose: () => void;
  onOpenInWindow: (record: VaultRecord) => void;
  onRelocate: (record: VaultRecord) => void;
  onCopy: (record: VaultRecord) => void;
  onRemove: (record: VaultRecord) => void;
}) {
  const openIds = Object.values(session.windowVaults);
  return (
    <AppDialog
      open={open}
      size="settings"
      title="管理最近仓库"
      description="最近列表只记录位置。移除记录不会删除磁盘上的任何文件；永久删除仓库请在系统文件管理器中操作。"
      onClose={onClose}
      footer={<Button onClick={onClose}>关闭</Button>}
    >
      {session.recentVaults.length === 0 ? (
        <NoData size="small" variant="simple" icon={<Leaf size={32} />} title="最近列表是空的" description="新建仓库或打开本地文件夹后，它们会出现在这里。" />
      ) : (
        <div className="manage-list">
          {session.recentVaults.map((record) => (
            <ManageRow
              key={record.id}
              record={record}
              isOpen={openIds.includes(record.id)}
              onOpenInWindow={onOpenInWindow}
              onRelocate={onRelocate}
              onCopy={onCopy}
              onRemove={onRemove}
            />
          ))}
        </div>
      )}
    </AppDialog>
  );
}

interface VaultActionsOptions {
  /** 打开其他仓库之前执行：保存并释放当前仓库的界面资源，失败时中止切换。 */
  beforeOpen?: () => Promise<void>;
  onOpened: (opened: OpenedVault) => void;
  /** 最近列表发生变化后调用。 */
  onChanged: () => Promise<unknown>;
  /** 当前仓库的界面资源已经释放、打开目标却失败时调用。 */
  afterReleaseFailed?: () => Promise<void>;
}

export interface VaultActions {
  openCreate: () => void;
  openManage: () => void;
  openLocal: () => Promise<void>;
  openRecord: (record: VaultRecord) => Promise<void>;
  relocate: (record: VaultRecord) => Promise<void>;
  removeRecent: (record: VaultRecord) => Promise<void>;
  openInNewWindow: (vaultId: string | null) => Promise<void>;
  requestCopy: (record: VaultRecord) => void;
  dialogs: (session: DeviceSession) => ReactNode;
}

/** 启动器与工作区共用的仓库操作：打开本地文件夹、新建、重新定位、复制、移除最近记录、在新窗口打开。 */
export function useVaultActions(options: VaultActionsOptions): VaultActions {
  const callbacks = useRef(options);
  callbacks.current = options;
  const { active } = useApp();
  const activeRef = useRef(active);
  activeRef.current = active;
  const pendingExternal = useRef<Exclude<PickedDirectory, string> | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [pendingFolder, setPendingFolder] = useState<VaultInspection | null>(null);
  const [manageOpen, setManageOpen] = useState(false);
  const [copyTarget, setCopyTarget] = useState<VaultRecord | null>(null);
  const [dialogError, setDialogError] = useState('');
  const [busy, setBusy] = useState(false);

  const report = (error: unknown) => showNotice(failureMessage(error), 'error');
  const rememberParentOf = (rootPath: string) => {
    const parent = parentOf(rootPath);
    if (parent) rememberVaultParent(parent);
  };

  /** 依次完成目标预检、保存并释放当前仓库、打开目标。预检与保存失败时当前仓库不受影响。 */
  async function handoff(precheck: () => Promise<unknown>, open: () => Promise<void>) {
    await precheck();
    await callbacks.current.beforeOpen?.();
    if (activeRef.current) await flushMobileExternal(activeRef.current.vault.id);
    try {
      await open();
    } catch (error) {
      await callbacks.current.afterReleaseFailed?.();
      throw error;
    }
  }

  const openLocal = useCallback(async () => {
    let picked: PickedDirectory | null;
    try {
      picked = await pickDirectory('选择笔记所在的文件夹');
    } catch (error) {
      report(error);
      return;
    }
    if (!picked) return;
    const external = typeof picked === 'string' ? null : picked;
    let target: string;
    let inspection: VaultInspection;
    try {
      target = typeof picked === 'string' ? picked : await importMobileExternal(picked);
      inspection = await vaultApi.inspectVault(target);
    } catch (error) {
      report(error);
      return;
    }
    if (inspection.state === 'invalid') {
      pendingExternal.current = null;
      showNotice(inspection.message ?? '仓库元数据无效。', 'error');
      return;
    }
    if (inspection.state === 'new') {
      pendingExternal.current = external;
      setDialogError('');
      setPendingFolder(inspection);
      return;
    }
    try {
      const vaultId = inspection.vaultId;
      if (inspection.state !== 'valid' || !vaultId) throw new Error(inspection.message ?? '仓库元数据无效。');
      const existing = external ? mobileExternalLink(vaultId) : null;
      if (existing) {
        await removeLocalEntry(target, { recursive: true });
        target = existing.localPath;
        inspection = await vaultApi.inspectVault(target);
        if (inspection.state !== 'valid' || inspection.vaultId !== vaultId) throw new Error(inspection.message ?? '已关联的私有仓库无法使用。');
      }
      // 目录的重复与嵌套检查在选择目录时已经完成；打开时由核心再次检查身份并登记最近记录
      await handoff(() => Promise.resolve(), async () => {
        await importMobileExternalInto(vaultId);
        const opened = await vaultApi.openVault(inspection.rootPath, null, false);
        if (external) linkMobileExternal(opened.active.vault.id, opened.active.vault.rootPath, external);
        rememberParentOf(inspection.rootPath);
        callbacks.current.onOpened(opened);
      });
    } catch (error) {
      report(error);
      await callbacks.current.onChanged();
    }
  }, []);

  const openRecord = useCallback(async (record: VaultRecord) => {
    try {
      await handoff(() => vaultApi.precheckVault(record.id), async () => {
        await importMobileExternalInto(record.id);
        const active = await vaultApi.switchVault(record.id);
        callbacks.current.onOpened({ active, fresh: false });
      });
    } catch (error) {
      report(new Error(`无法切换到「${record.name}」。${failureMessage(error)}`));
      await callbacks.current.onChanged();
    }
  }, []);

  const confirmInitialize = async () => {
    const folder = pendingFolder;
    if (!folder) return;
    setBusy(true);
    setDialogError('');
    try {
      // 文件夹的重复与嵌套检查在选择目录时已经完成，这里只等待当前仓库保存并释放
      await handoff(() => Promise.resolve(), async () => {
        const opened = await vaultApi.openVault(folder.rootPath, 'personal', true);
        if (pendingExternal.current) linkMobileExternal(opened.active.vault.id, opened.active.vault.rootPath, pendingExternal.current, true);
        pendingExternal.current = null;
        setPendingFolder(null);
        rememberParentOf(folder.rootPath);
        callbacks.current.onOpened(opened);
      });
    } catch (error) {
      setDialogError(failureMessage(error));
    } finally {
      setBusy(false);
    }
  };

  const createVault = async (parentPath: string, name: string, guide: boolean) => {
    setBusy(true);
    setDialogError('');
    try {
      await handoff(() => vaultApi.checkCreate(parentPath, name), async () => {
        const active = await vaultApi.createVault(parentPath, name, 'personal', guide);
        setCreateOpen(false);
        rememberVaultParent(parentPath);
        callbacks.current.onOpened({ active, fresh: true });
      });
    } catch (error) {
      setDialogError(failureMessage(error));
    } finally {
      setBusy(false);
    }
  };

  const copyVault = async (parentPath: string, name: string) => {
    if (!copyTarget) return;
    setBusy(true);
    setDialogError('');
    try {
      await vaultApi.checkCreate(parentPath, name);
      const created = await vaultApi.copyVault(parentPath, name, copyTarget.id);
      setCopyTarget(null);
      showNotice(`仓库副本「${created.name}」已经创建，使用新的仓库与文档身份。`);
      rememberVaultParent(parentPath);
      await callbacks.current.onChanged();
    } catch (error) {
      setDialogError(failureMessage(error));
    } finally {
      setBusy(false);
    }
  };

  const relocate = async (record: VaultRecord) => {
    let picked: PickedDirectory | null;
    try {
      picked = await pickDirectory(`选择「${record.name}」移动后的仓库根目录`);
    } catch (error) {
      report(error);
      return;
    }
    if (!picked) return;
    const external = typeof picked === 'string' ? null : picked;
    let target: string;
    try {
      target = typeof picked === 'string' ? picked : await importMobileExternal(picked);
    } catch (error) {
      report(error);
      return;
    }
    try {
      await handoff(async () => {
        const inspection = await vaultApi.inspectVault(target);
        // 目录本身的检查结果（重复、嵌套、元数据无效）带有具体原因，直接展示
        if (inspection.state === 'invalid') throw new Error(inspection.message ?? '仓库元数据无效。');
        if (inspection.state !== 'valid' || inspection.vaultId !== record.id) {
          throw new Error(`所选目录不是「${record.name}」移动后的仓库根目录，请选择包含 .moninote 的那一层目录。`);
        }
      }, async () => {
        const active = await vaultApi.relocateVault(record.id, target);
        if (external) linkMobileExternal(active.vault.id, active.vault.rootPath, external);
        showNotice(`「${record.name}」已经指向新的位置。`);
        callbacks.current.onOpened({ active, fresh: false });
      });
    } catch (error) {
      report(error);
      await callbacks.current.onChanged();
    }
  };

  const removeRecent = async (record: VaultRecord) => {
    try {
      await vaultApi.removeRecent(record.id);
      showNotice(`已从最近列表移除「${record.name}」，磁盘上的文件保持不变。`);
      await callbacks.current.onChanged();
    } catch (error) {
      report(error);
    }
  };

  const openInNewWindow = async (vaultId: string | null): Promise<void> => {
    if (isMobilePlatform()) {
      showNotice('移动端使用单窗口工作区。', 'error');
      return;
    }
    try {
      await vaultApi.openWindow(vaultId);
    } catch (error) {
      report(error);
    }
  };

  const dialogs = (session: DeviceSession) => (
    <>
      <CreateVaultDialog open={createOpen} busy={busy} error={dialogError} onClose={() => setCreateOpen(false)} onSubmit={createVault} />
      <ConfirmInitializeDialog inspection={pendingFolder} busy={busy} error={dialogError} onClose={() => {
        pendingExternal.current = null;
        setPendingFolder(null);
      }} onConfirm={confirmInitialize} />
      <CopyVaultDialog source={copyTarget} busy={busy} error={dialogError} onClose={() => setCopyTarget(null)} onSubmit={copyVault} />
      <ManageVaultsDialog
        open={manageOpen}
        session={session}
        onClose={() => setManageOpen(false)}
        onOpenInWindow={(record) => void openInNewWindow(record.id)}
        onRelocate={(record) => void relocate(record)}
        onCopy={(record) => {
          setDialogError('');
          setCopyTarget(record);
        }}
        onRemove={(record) => void removeRecent(record)}
      />
    </>
  );

  return {
    openCreate: () => {
      setDialogError('');
      setCreateOpen(true);
    },
    openManage: () => {
      setManageOpen(true);
      // 管理对话框列出全部最近仓库的可用状态，打开时重新探测
      void vaultApi.refreshAvailability().catch((error: unknown) => showNotice(`无法刷新仓库状态：${failureMessage(error)}`, 'error'));
    },
    openLocal,
    openRecord,
    relocate,
    removeRecent,
    openInNewWindow,
    requestCopy: (record: VaultRecord) => {
      setDialogError('');
      setCopyTarget(record);
    },
    dialogs,
  };
}
