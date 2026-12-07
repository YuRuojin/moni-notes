import type { SyncState } from '../types';

export interface SyncBadgeView {
  label: string;
  tone: 'neutral' | 'active' | 'success' | 'warning' | 'danger';
}

const statusText: Record<SyncState['status'], string> = {
  idle: '仅保存在这台设备',
  syncing: '正在同步',
  synced: '已同步',
  offlineWaiting: '等待网络',
  authFailed: '登录已失效',
  protocolMismatch: '同步协议版本不一致',
  paused: '同步已暂停',
  conflict: '存在同步冲突',
};

const statusTone: Record<SyncState['status'], SyncBadgeView['tone']> = {
  idle: 'neutral',
  syncing: 'active',
  synced: 'success',
  offlineWaiting: 'warning',
  authFailed: 'danger',
  protocolMismatch: 'danger',
  paused: 'neutral',
  conflict: 'danger',
};

/** 同步状态的展示文字。暂停优先于运行状态，后台与仅在打开时同步的策略分别注明。 */
export function syncBadge(state: SyncState): SyncBadgeView {
  const status = state.paused ? 'paused' : state.status;
  const policy = state.policy === 'background' ? '后台同步' : '打开时同步';
  const pending = state.pending > 0 ? ` · ${state.pending} 项待发送` : '';
  const conflicts = state.conflicts > 0 ? ` · ${state.conflicts} 处冲突` : '';
  return {
    label: status === 'idle' ? statusText.idle : `${statusText[status]} · ${policy}${pending}${conflicts}`,
    tone: statusTone[status],
  };
}
