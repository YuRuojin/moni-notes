import { useEffect, useRef, useState } from 'react';
import { Button, NoData } from 'animal-island-ui';
import { open as selectDirectory } from '@tauri-apps/plugin-dialog';
import { AlertTriangle, CheckCircle2, ExternalLink, FolderOpen } from 'lucide-react';
import { AppDialog } from '../components/AppDialog';
import { commandBus } from '../commands/registry';
import { legacyPrototypeNotes, readLegacyPrototype, type LegacyPrototypeVault } from '../lib/legacyPrototype';
import { showNotice } from '../lib/notify';
import { failureMessage, vaultApi } from '../lib/vaultApi';
import { useApp } from './AppContext';
import { joinDisplayPath, vaultTypeIcon } from './VaultDialogs';
import type {
  LegacyAttachment,
  LegacyDocumentReport,
  LegacyMigrationDocument,
  LegacyMigrationReport,
} from '../types';

/** 尚未完成迁移的原型仓库及其目标父目录，关闭向导后仍然保留，便于从中断处继续。 */
const PENDING_KEY = 'moni-notes.legacyMigration.v1';
const LAST_PARENT_KEY = 'moni-notes.lastVaultParent.v1';

type PlanStatus = 'pending' | 'running' | 'done' | 'partial' | 'failed';

interface VaultPlan {
  vault: LegacyPrototypeVault;
  noteCount: number;
  parent: string;
  status: PlanStatus;
  report: LegacyMigrationReport | null;
  error: string;
}

function readPendingParents(): Record<string, string> {
  const stored = localStorage.getItem(PENDING_KEY);
  if (!stored) return {};
  const parsed = JSON.parse(stored) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('迁移进度记录格式无效。');
  return parsed as Record<string, string>;
}

function savePendingParents(plan: VaultPlan[]) {
  const pending: Record<string, string> = {};
  for (const item of plan) {
    if (item.status !== 'done') pending[item.vault.id] = item.parent;
  }
  if (Object.keys(pending).length) localStorage.setItem(PENDING_KEY, JSON.stringify(pending));
  else localStorage.removeItem(PENDING_KEY);
}

function parentOf(rootPath: string) {
  return rootPath.replace(/[\\/][^\\/]+$/, '');
}

/** 从原型正文中找出指向本地附件的图片引用，交给 Rust 校验迁移后是否仍然可以解析。 */
function attachmentReferences(documents: LegacyMigrationDocument[]): LegacyAttachment[] {
  const attachments: LegacyAttachment[] = [];
  const seen = new Set<string>();
  const pattern = /!\[[^\]]*\]\(\s*([^)\s]+)(?:\s+[^)]*)?\s*\)/g;
  for (const document of documents) {
    for (const match of document.content.matchAll(pattern)) {
      const target = match[1];
      if (!target || /^(?:[a-z]+:)?\/\//i.test(target) || target.startsWith('data:')) continue;
      const key = `${document.id}\u0000${target}`;
      if (seen.has(key)) continue;
      seen.add(key);
      attachments.push({ legacyDocumentId: document.id, target });
    }
  }
  return attachments;
}

const statusText: Record<PlanStatus, string> = {
  pending: '等待迁移',
  running: '正在迁移',
  done: '迁移完成',
  partial: '部分文档未能迁移',
  failed: '迁移失败',
};

export function LegacyMigrationDialog() {
  const { migrationOpen, closeMigration, session, refreshSession, legacyAvailable } = useApp();
  const [plans, setPlans] = useState<VaultPlan[]>([]);
  const [running, setRunning] = useState(false);
  const [loadError, setLoadError] = useState('');
  const stopRequested = useRef(false);
  const plansRef = useRef<VaultPlan[]>([]);
  plansRef.current = plans;
  // 迁移完成后最近记录会刷新；计划只在打开向导时根据当时的迁移标记生成，避免报告被重置
  const targetsRef = useRef(session.legacyTargets);
  targetsRef.current = session.legacyTargets;

  useEffect(() => {
    if (!migrationOpen) return;
    setLoadError('');
    setRunning(false);
    stopRequested.current = false;
    try {
      const prototype = readLegacyPrototype();
      const pending = readPendingParents();
      const fallbackParent = localStorage.getItem(LAST_PARENT_KEY) ?? '';
      const targets = targetsRef.current;
      setPlans(prototype.vaults.map((vault) => {
        const target = targets[vault.id];
        return {
          vault,
          noteCount: legacyPrototypeNotes(vault).length,
          parent: target ? parentOf(target.rootPath) : pending[vault.id] ?? fallbackParent,
          status: target ? 'done' : 'pending',
          report: null,
          error: '',
        };
      }));
    } catch (error) {
      setLoadError(failureMessage(error));
      setPlans([]);
    }
  }, [migrationOpen]);

  function updatePlan(id: string, patch: Partial<VaultPlan>) {
    setPlans((current) => {
      const next = current.map((plan) => (plan.vault.id === id ? { ...plan, ...patch } : plan));
      savePendingParents(next);
      return next;
    });
  }

  async function migrateOne(plan: VaultPlan) {
    const { vault } = plan;
    updatePlan(vault.id, { status: 'running', error: '', report: null });
    try {
      // 原型正文保存在文档存储中，读取它的库只在真正开始迁移时加载
      const { readLegacyDocument } = await import('../lib/legacyDocuments');
      const documents: LegacyMigrationDocument[] = [];
      const unreadable: LegacyDocumentReport[] = [];
      for (const note of legacyPrototypeNotes(vault)) {
        try {
          documents.push({ id: note.id, name: note.name, path: note.path, content: await readLegacyDocument(note.id) });
        } catch (error) {
          unreadable.push({ legacyDocumentId: note.id, path: note.path.join('/'), status: 'failed', message: `原型正文无法读取：${failureMessage(error)}` });
        }
      }
      const report = await vaultApi.migrateLegacyVault(plan.parent, { id: vault.id, name: vault.name, type: vault.type, documents }, attachmentReferences(documents));
      const merged: LegacyMigrationReport = unreadable.length
        ? { ...report, status: 'partial', documents: [...report.documents, ...unreadable] }
        : report;
      updatePlan(vault.id, { status: merged.status === 'completed' ? 'done' : 'partial', report: merged });
    } catch (error) {
      updatePlan(vault.id, { status: 'failed', error: failureMessage(error) });
    }
    await refreshSession();
  }

  async function migrateSingle(plan: VaultPlan) {
    setRunning(true);
    try {
      await migrateOne(plan);
    } finally {
      setRunning(false);
    }
  }

  async function migrateAll() {
    setRunning(true);
    stopRequested.current = false;
    try {
      for (const plan of plansRef.current) {
        if (plan.status === 'done') continue;
        if (stopRequested.current) break;
        await migrateOne(plan);
      }
    } finally {
      setRunning(false);
    }
  }

  function openMigrated(vaultId: string) {
    closeMigration();
    void commandBus.execute('vault.open', { scope: 'launcher', vaultId });
  }

  function pickParent(plan: VaultPlan) {
    void selectDirectory({ directory: true, multiple: false, title: `选择「${plan.vault.name}」迁移后的父目录` })
      .then((selected) => {
        if (typeof selected === 'string') updatePlan(plan.vault.id, { parent: selected, status: session.legacyTargets[plan.vault.id] ? 'done' : 'pending', report: null, error: '' });
      })
      .catch((error: unknown) => showNotice(failureMessage(error), 'error'));
  }

  const runnable = plans.filter((plan) => plan.status !== 'done');
  const migratedCount = plans.filter((plan) => plan.status === 'done').length;

  return (
    <AppDialog
      open={migrationOpen}
      size="settings"
      title="迁移原型数据"
      description="把浏览器原型中的笔记导出为真实的本地仓库。原型数据在迁移后继续保留，清除原型数据请在设置的数据分类中单独进行。"
      onClose={() => {
        if (!running) closeMigration();
      }}
      footer={running ? (
        <>
          <span className="migration-footer-note">当前仓库的迁移完成后停止，已经写入的仓库保持可用。</span>
          <Button onClick={() => {
            stopRequested.current = true;
          }}>停止</Button>
        </>
      ) : (
        <>
          <Button onClick={closeMigration}>完成</Button>
          <Button type="primary" disabled={!runnable.length || Boolean(loadError)} onClick={() => void migrateAll()}>
            {migratedCount ? '继续迁移' : '开始迁移'}
          </Button>
        </>
      )}
    >
      {loadError ? (
        <NoData size="small" variant="simple" icon={<AlertTriangle size={32} />} title="原型数据无法读取" description={loadError} />
      ) : plans.length === 0 ? (
        <NoData size="small" variant="simple" icon={<CheckCircle2 size={32} />} title="没有需要迁移的原型数据" description={legacyAvailable ? '打开向导时没有找到原型仓库。' : '原型数据已经清除。'} />
      ) : (
        <div className="migration-list">
          {plans.map((plan) => {
            const target = session.legacyTargets[plan.vault.id];
            const preview = joinDisplayPath(plan.parent, plan.vault.name);
            const report = plan.report;
            // 本次打开向导之后的迁移使用完整报告；之前完成的仓库使用设备会话中保存的报告摘要
            const saved = target?.report ?? null;
            const written = report ? report.documents.filter((document) => document.status === 'written').length : saved?.written ?? 0;
            const skipped = report ? report.documents.filter((document) => document.status === 'skipped').length : saved?.skipped ?? 0;
            const failedDocuments = report?.documents.filter((document) => document.status === 'failed') ?? [];
            const unresolved = report ? report.attachmentReferences.filter((reference) => !reference.resolved) : saved?.unresolvedAttachments ?? [];
            const openVaultId = report?.vaultId ?? target?.vaultId ?? null;
            const relocated = Boolean(target && target.rootPath.replace(/[\\/]+$/, '').toLowerCase() !== preview.replace(/[\\/]+$/, '').toLowerCase());
            const canRun = plan.status !== 'done' && !relocated && Boolean(plan.parent) && !running;
            return (
              <section className="migration-row" key={plan.vault.id} data-status={plan.status}>
                <div className="migration-row-head">
                  <span className={`manage-icon is-${plan.vault.type}`}>{vaultTypeIcon({ vaultType: plan.vault.type })}</span>
                  <div className="manage-copy">
                    <strong>{plan.vault.name}</strong>
                    <span>{plan.noteCount} 篇笔记</span>
                  </div>
                  <span className={`migration-status is-${plan.status}`}>
                    {plan.status === 'done' ? <CheckCircle2 size={16} /> : plan.status === 'partial' || plan.status === 'failed' ? <AlertTriangle size={16} /> : null}
                    {statusText[plan.status]}
                  </span>
                  {canRun ? <Button size="small" type="primary" onClick={() => void migrateSingle(plan)}>迁移这个仓库</Button> : null}
                </div>
                <div className="migration-target">
                  <Button className="vault-path-button" disabled={running || plan.status === 'done'} icon={<FolderOpen size={16} />} onClick={() => pickParent(plan)}>
                    {plan.parent || '选择目标父目录'}
                  </Button>
                  <span className="migration-target-path">
                    {plan.status === 'done' && target ? `已经迁移到 ${target.rootPath}` : preview}
                  </span>
                </div>
                {relocated ? <p className="migration-warning">这个原型仓库已经迁移到 {target?.rootPath}。重复迁移必须使用原来的目标位置，否则会生成重复仓库。</p> : null}
                {plan.error ? <p className="migration-warning" role="alert">{plan.error}</p> : null}
                {written + skipped + failedDocuments.length > 0 || unresolved.length ? (
                  <div className="migration-report">
                    <p>
                      写入 {written} 篇，内容相同跳过 {skipped} 篇，失败 {failedDocuments.length} 篇。
                      {unresolved.length ? ` 有 ${unresolved.length} 处附件引用在目标仓库中找不到文件，请手动复制对应附件。` : ''}
                    </p>
                    {failedDocuments.map((document) => (
                      <p className="migration-warning" key={`${document.legacyDocumentId}-${document.path}`}>{document.path}：{document.message ?? '迁移失败。'}</p>
                    ))}
                    {unresolved.map((reference) => (
                      <p className="migration-warning" key={`${reference.legacyDocumentId}-${reference.target}`}>{reference.target}：附件文件不存在。</p>
                    ))}
                    {openVaultId ? <Button size="small" icon={<ExternalLink size={16} />} onClick={() => openMigrated(openVaultId)}>打开仓库</Button> : null}
                  </div>
                ) : null}
              </section>
            );
          })}
        </div>
      )}
    </AppDialog>
  );
}
