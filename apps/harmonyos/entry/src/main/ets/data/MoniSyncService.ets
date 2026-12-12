import { common } from '@kit.AbilityKit';
import { preferences } from '@kit.ArkData';
import { util } from '@kit.ArkTS';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { moniHasPassword, moniReadPassword, moniSavePassword } from './MoniCredentials';
import { MoniSyncEngine } from './MoniSyncEngine';
import { moniTimestamp } from './MoniPaths';
import { moniVault } from './MoniVault';
import { MoniNormalizedProfile, MoniWebDavClient, moniNormalizeProfile } from './MoniWebDavClient';
import { MoniSyncChange, MoniSyncFailure, MoniSyncHooks, MoniSyncOutcome, MoniSyncProfile, MoniSyncProgress,
  MoniSyncStatus } from '../model/MoniSyncModels';

const SYNC_STORE: preferences.Options = { name: 'moni-notes-sync' };
const EDIT_DEBOUNCE_MS: number = 3000;
const POLL_INTERVAL_MS: number = 30000;

// 页面交给同步服务的回调
export class MoniSyncHandlers {
  flushDraft: () => Promise<void> = async (): Promise<void> => {};
  beforeLocalChange: (relativePath: string) => Promise<void> = async (_relativePath: string): Promise<void> => {};
  isActiveNote: (relativePath: string) => boolean = (_relativePath: string): boolean => false;
  replaceActiveDraft: (relativePath: string, content: string) => void =
    (_relativePath: string, _content: string): void => {};
  onProgress: (progress: MoniSyncProgress) => void = (_progress: MoniSyncProgress): void => {};
  onStatus: (status: MoniSyncStatus) => void = (_status: MoniSyncStatus): void => {};
  onChanges: (changes: MoniSyncChange[]) => void = (_changes: MoniSyncChange[]): void => {};
}

// 服务器设置保存在应用偏好里，密码单独保存在系统安全存储
class MoniSyncSettings {
  private readonly store: preferences.Preferences;

  constructor(context: common.UIAbilityContext) {
    this.store = preferences.getPreferencesSync(context, SYNC_STORE);
  }

  profile(): MoniSyncProfile {
    return new MoniSyncProfile(this.store.getSync('server-url', '') as string,
      this.store.getSync('remote-directory', '') as string, this.store.getSync('username', '') as string,
      this.store.getSync('allow-cleartext', false) as boolean);
  }

  saveProfile(profile: MoniSyncProfile): void {
    this.store.putSync('server-url', profile.serverUrl.trim());
    this.store.putSync('remote-directory', profile.remoteDirectory.trim());
    this.store.putSync('username', profile.username);
    this.store.putSync('allow-cleartext', profile.allowCleartext);
    this.store.flush();
  }

  deviceId(): string {
    let identifier: string = this.store.getSync('device-id', '') as string;
    if (identifier.length === 0) {
      identifier = util.generateRandomUUID(false).replace(/-/g, '').substring(0, 8);
      this.store.putSync('device-id', identifier);
      this.store.flush();
    }
    return identifier;
  }
}

function asFailure(error: Error, occurredAt: string): MoniSyncFailure {
  const failure: MoniSyncFailure = error as MoniSyncFailure;
  const hasCode: boolean = typeof failure.code === 'string' && failure.code.length > 0;
  const hasTime: boolean = typeof failure.occurredAt === 'string';
  const message: string = error.message;
  // 同步失败的原因只记录错误码与消息，不涉及正文与凭据
  hilog.error(0x0000, 'MoniSync',
    `failure code=${hasCode ? failure.code : 'none'} message=${typeof message === 'string' ? message : 'none'}`);
  if (hasCode && hasTime) {
    return failure;
  }
  const text: string = typeof message === 'string' && message.length > 0 ? message : '同步过程发生未知错误';
  return new MoniSyncFailure('internal', text, occurredAt);
}

function summarize(outcome: MoniSyncOutcome): string {
  const parts: string[] = [];
  if (outcome.pushed > 0) {
    parts.push(`上传 ${outcome.pushed}`);
  }
  if (outcome.pulled > 0) {
    parts.push(`下载 ${outcome.pulled}`);
  }
  if (outcome.deletedLocal + outcome.deletedRemote > 0) {
    parts.push(`删除 ${outcome.deletedLocal + outcome.deletedRemote}`);
  }
  if (outcome.renamed > 0) {
    parts.push(`重命名 ${outcome.renamed}`);
  }
  if (outcome.conflicts > 0) {
    parts.push(`冲突 ${outcome.conflicts}`);
  }
  return parts.length === 0 ? '本地与远程内容一致' : parts.join('，');
}

// 基线与远程位置绑定：服务器地址或远程目录改变后，旧基线不再参与比较
function remoteKeyOf(profile: MoniSyncProfile): string {
  const normalized: MoniNormalizedProfile = moniNormalizeProfile(profile);
  return `${normalized.serverUrl}|${normalized.directory}`;
}

// 同步任务串行执行：执行期间收到的请求合并为下一轮
export class MoniSyncService {
  private settings: MoniSyncSettings | undefined = undefined;
  private handlers: MoniSyncHandlers = new MoniSyncHandlers();
  private hooks: MoniSyncHooks = new MoniSyncHooks();
  private status: MoniSyncStatus = new MoniSyncStatus();
  private running: boolean = false;
  private requested: boolean = false;
  private forced: boolean = false;
  private editTimer: number = -1;
  private pollTimer: number = -1;

  configure(context: common.UIAbilityContext, handlers: MoniSyncHandlers): void {
    this.settings = new MoniSyncSettings(context);
    this.handlers = handlers;
    this.hooks = new MoniSyncHooks();
    this.hooks.progress = (progress: MoniSyncProgress): void => {
      handlers.onProgress(progress);
    };
    this.hooks.flushDraft = async (): Promise<void> => {
      await handlers.flushDraft();
    };
    this.hooks.beforeLocalChange = async (relativePath: string): Promise<void> => {
      await handlers.beforeLocalChange(relativePath);
    };
    this.hooks.isActiveNote = (relativePath: string): boolean => handlers.isActiveNote(relativePath);
    this.hooks.replaceActiveDraft = (relativePath: string, content: string): void => {
      handlers.replaceActiveDraft(relativePath, content);
    };
    const status: MoniSyncStatus = new MoniSyncStatus();
    status.configured = this.profile().serverUrl.length > 0;
    status.state = status.configured ? 'idle' : 'unconfigured';
    this.publish(status);
  }

  currentStatus(): MoniSyncStatus {
    return this.status;
  }

  profile(): MoniSyncProfile {
    return this.requireSettings().profile();
  }

  hasPassword(): Promise<boolean> {
    return moniHasPassword();
  }

  private requireSettings(): MoniSyncSettings {
    if (this.settings === undefined) {
      throw new Error('同步服务尚未初始化');
    }
    return this.settings;
  }

  private publish(status: MoniSyncStatus): void {
    this.status = status;
    this.handlers.onStatus(status);
  }

  async saveProfile(profile: MoniSyncProfile, password: string | undefined): Promise<void> {
    moniNormalizeProfile(profile);
    this.requireSettings().saveProfile(profile);
    if (password !== undefined) {
      await moniSavePassword(password);
    }
    if (this.status.state === 'unconfigured') {
      const status: MoniSyncStatus = new MoniSyncStatus();
      status.configured = true;
      status.state = 'idle';
      this.publish(status);
    }
    this.requestSync();
  }

  // 返回远程目录的内容概况
  async testConnection(profile: MoniSyncProfile, password: string | undefined): Promise<string> {
    const secret: string = password !== undefined ? password : (await moniReadPassword()) ?? '';
    const client: MoniWebDavClient = new MoniWebDavClient(profile, secret);
    try {
      await client.probeServer();
      const created: boolean = await client.ensureRoot();
      const listing = await client.list();
      const directory: string = created ? '远程目录已创建，' : '远程目录';
      return `连接成功：${directory}包含 ${listing.files.size} 个文件与 ${listing.collections.length} 个目录`;
    } finally {
      client.close();
    }
  }

  // 强制模式用于确认“仍然删除”，只对接下来的一轮生效
  requestSync(force: boolean = false): void {
    if (force) {
      this.forced = true;
    }
    if (this.running) {
      this.requested = true;
      return;
    }
    this.running = true;
    this.runLoop().finally((): void => {
      this.running = false;
      this.forced = false;
    });
  }

  // 编辑停顿一段时间后同步，期间产生的新编辑由下一轮同步上传
  notifyLocalEdit(): void {
    if (!this.status.configured) {
      return;
    }
    if (this.editTimer >= 0) {
      clearTimeout(this.editTimer);
    }
    this.editTimer = setTimeout((): void => {
      this.editTimer = -1;
      this.requestSync();
    }, EDIT_DEBOUNCE_MS);
  }

  startPolling(): void {
    if (this.pollTimer < 0) {
      this.pollTimer = setInterval((): void => {
        this.requestSync();
      }, POLL_INTERVAL_MS);
    }
    this.requestSync();
  }

  stopPolling(): void {
    if (this.pollTimer >= 0) {
      clearInterval(this.pollTimer);
      this.pollTimer = -1;
    }
  }

  private async runLoop(): Promise<void> {
    do {
      this.requested = false;
      await this.runPass();
    } while (this.requested);
  }

  private async runPass(): Promise<void> {
    if (this.settings === undefined) {
      return;
    }
    const profile: MoniSyncProfile = this.requireSettings().profile();
    if (profile.serverUrl.length === 0) {
      this.publish(new MoniSyncStatus());
      return;
    }
    const syncing: MoniSyncStatus = new MoniSyncStatus();
    syncing.configured = true;
    syncing.state = 'syncing';
    syncing.lastSyncedAt = this.status.lastSyncedAt;
    syncing.summary = this.status.summary;
    syncing.conflicts = this.status.conflicts;
    this.publish(syncing);
    const now: string = moniTimestamp();
    try {
      const password: string = (await moniReadPassword()) ?? '';
      const client: MoniWebDavClient = new MoniWebDavClient(profile, password);
      try {
        const engine: MoniSyncEngine = new MoniSyncEngine(moniVault, client, this.requireSettings().deviceId(),
          remoteKeyOf(profile), this.hooks);
        const outcome: MoniSyncOutcome = await engine.run(this.forced);
        const status: MoniSyncStatus = new MoniSyncStatus();
        status.configured = true;
        status.state = 'synced';
        status.lastSyncedAt = now;
        status.summary = summarize(outcome);
        status.conflicts = outcome.pendingConflicts;
        this.publish(status);
        if (outcome.changes.length > 0) {
          this.handlers.onChanges(outcome.changes);
        }
        // 同步期间本地文件发生了变化，或者刚生成了冲突副本，立即再同步一轮
        if (outcome.deferred || outcome.conflicts > 0) {
          this.requested = true;
        }
      } finally {
        client.close();
      }
    } catch (error) {
      const failed: MoniSyncStatus = new MoniSyncStatus();
      failed.configured = true;
      failed.state = 'failed';
      failed.lastSyncedAt = this.status.lastSyncedAt;
      failed.summary = this.status.summary;
      failed.failure = asFailure(error as Error, now);
      failed.conflicts = this.status.conflicts;
      this.publish(failed);
    }
  }
}

export const moniSync: MoniSyncService = new MoniSyncService();
