import { fileIo as fs } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import { MoniLocalFile, MoniRemoteFile, MoniSnapshot, MoniSyncChange, MoniSyncConflict, MoniSyncFailure,
  MoniSyncHooks, MoniSyncOutcome, MoniSyncProgress } from '../model/MoniSyncModels';
import { MoniWebDavClient, moniSyncFailure } from './MoniWebDavClient';
import { MoniVault } from './MoniVault';
import { moniEntryName, moniFileHash, moniIsMissing, moniIsNote, moniParentPath, moniTemporaryName,
  moniTimestamp } from './MoniPaths';

const STATE_FILE: string = 'webdav.json';
const STATE_VERSION: number = 1;
const DELETION_RETENTION_MS: number = 30 * 24 * 60 * 60 * 1000;
// 一轮同步里同一端的删除超过现有文件的这个比例时停止，避免另一端的目录被清空或重建时误删这一端的内容
const MASS_DELETE_RATIO: number = 0.5;
const ACTION_NONE: string = 'none';
const ACTION_UPLOAD: string = 'upload';
const ACTION_CREATE: string = 'create';
const ACTION_RESTORE_LOCAL: string = 'restore-local';
const ACTION_DOWNLOAD: string = 'download';
const ACTION_DOWNLOAD_NEW: string = 'download-new';
const ACTION_CONFLICT: string = 'conflict';
const ACTION_RESTORE_REMOTE: string = 'restore-remote';
const ACTION_DELETE_LOCAL: string = 'delete-local';
const ACTION_DELETE_REMOTE: string = 'delete-remote';
const ACTION_RETRY_DELETE: string = 'retry-delete';
const ACTION_FORGET: string = 'forget';

class MoniBaselineFile {
  hash: string;
  etag: string;

  constructor(hash: string, etag: string) {
    this.hash = hash;
    this.etag = etag;
  }
}

class MoniDeletionMark {
  hash: string;
  etag: string;
  deletedAt: string;

  constructor(hash: string, etag: string, deletedAt: string) {
    this.hash = hash;
    this.etag = etag;
    this.deletedAt = deletedAt;
  }
}

class MoniSyncState {
  lastSyncedAt: string = '';
  readonly files: Map<string, MoniBaselineFile> = new Map<string, MoniBaselineFile>();
  readonly directories: Set<string> = new Set<string>();
  readonly deletions: Map<string, MoniDeletionMark> = new Map<string, MoniDeletionMark>();
  conflicts: MoniSyncConflict[] = [];
}

interface MoniBaselineJson {
  path: string;
  hash: string;
  etag: string;
}

interface MoniDeletionJson {
  path: string;
  hash: string;
  etag: string;
  deletedAt: string;
}

interface MoniConflictJson {
  relativePath: string;
  copyPath: string;
  detectedAt: string;
}

interface MoniSyncStateJson {
  version: number;
  remote: string;
  lastSyncedAt: string;
  files: MoniBaselineJson[];
  directories: string[];
  deletions: MoniDeletionJson[];
  conflicts: MoniConflictJson[];
}

class MoniSyncStep {
  relativePath: string;
  action: string;

  constructor(relativePath: string, action: string) {
    this.relativePath = relativePath;
    this.action = action;
  }
}

function isNotFound(error: Error): boolean {
  return (error as MoniSyncFailure).code === 'webdav-not-found';
}

function isPrecondition(error: Error): boolean {
  return (error as MoniSyncFailure).code === 'webdav-precondition';
}

// 目录与文件名拼成相对路径，根目录下的文件没有目录前缀
function joinRelative(directory: string, name: string): string {
  return directory.length > 0 ? `${directory}/${name}` : name;
}

function hasConflict(state: MoniSyncState, path: string, copyPath: string): boolean {
  return state.conflicts.some((conflict: MoniSyncConflict): boolean =>
    conflict.relativePath === path && conflict.copyPath === copyPath);
}

export class MoniSyncEngine {
  private readonly vault: MoniVault;
  private readonly client: MoniWebDavClient;
  private readonly deviceId: string;
  private readonly remoteKey: string;
  private readonly hooks: MoniSyncHooks;
  private state: MoniSyncState = new MoniSyncState();
  private local: Map<string, MoniLocalFile> = new Map<string, MoniLocalFile>();
  private remote: Map<string, MoniRemoteFile> = new Map<string, MoniRemoteFile>();
  private localDirectories: Set<string> = new Set<string>();
  private remoteDirectories: Set<string> = new Set<string>();
  // 这一轮同步开始的时间，用于删除标记与冲突记录
  private timestamp: string = '';

  constructor(vault: MoniVault, client: MoniWebDavClient, deviceId: string, remoteKey: string,
    hooks: MoniSyncHooks) {
    this.vault = vault;
    this.client = client;
    this.deviceId = deviceId;
    this.remoteKey = remoteKey;
    this.hooks = hooks;
  }

  // 一次完整的同步：先取得两侧的完整快照，再逐项执行，每个成功的步骤都写回基线
  async run(forceDeletes: boolean): Promise<MoniSyncOutcome> {
    const outcome: MoniSyncOutcome = new MoniSyncOutcome();
    this.report('正在读取同步基线', 0, 0, '');
    this.state = await this.loadState();
    this.timestamp = moniTimestamp();
    this.report('正在读取远程目录', 0, 0, '');
    await this.client.ensureRoot();
    const listing = await this.client.list();
    this.remote = listing.files;
    this.remoteDirectories = new Set<string>(listing.collections);
    this.report('正在扫描本地仓库', 0, 0, '');
    await this.hooks.flushDraft();
    const snapshot: MoniSnapshot = await this.vault.snapshot();
    this.local = snapshot.files;
    this.localDirectories = new Set<string>(snapshot.directories);
    await this.dropPristineSeed(outcome);
    await this.cleanRemoteTemporaryFiles(listing.temporaryFiles);
    await this.pairRemoteRenames(outcome);
    await this.pairLocalRenames(outcome);
    const steps: MoniSyncStep[] = this.plan(forceDeletes);
    await this.openDirectories();
    let completed: number = 0;
    for (const step of steps) {
      this.report('正在同步', completed, steps.length, step.relativePath);
      await this.execute(step, outcome);
      completed += 1;
    }
    await this.closeDirectories();
    this.forgetExpiredDeletions();
    this.state.lastSyncedAt = moniTimestamp();
    await this.saveState();
    outcome.pendingConflicts = this.state.conflicts.map((conflict: MoniSyncConflict): MoniSyncConflict =>
      new MoniSyncConflict(conflict.relativePath, conflict.copyPath, conflict.detectedAt));
    return outcome;
  }

  // 首次同步时本地只有未改动的新手笔记，而远程仓库已经有内容：这是新设备连接已有仓库，
  // 移除新手笔记后完整下载远程内容。用户改动过任何一篇，或者远程为空，都按合并处理
  private async dropPristineSeed(outcome: MoniSyncOutcome): Promise<void> {
    if (this.state.files.size > 0 || this.state.deletions.size > 0 || this.remote.size === 0) {
      return;
    }
    if (!(await this.vault.isPristineSeed())) {
      return;
    }
    const removed: string[] = Array.from(this.local.keys());
    for (const path of removed) {
      await this.hooks.beforeLocalChange(path);
      outcome.changes.push(new MoniSyncChange('deleted', path, ''));
    }
    await this.vault.removeSeedNotes();
    this.local = new Map<string, MoniLocalFile>();
    this.localDirectories = new Set<string>();
  }

  private report(stage: string, completed: number, total: number, currentPath: string): void {
    this.hooks.progress(new MoniSyncProgress(stage, completed, total, currentPath));
  }

  private async loadState(): Promise<MoniSyncState> {
    const state: MoniSyncState = new MoniSyncState();
    const text: string | undefined = await this.vault.readState(STATE_FILE);
    if (text === undefined) {
      return state;
    }
    let parsed: MoniSyncStateJson;
    try {
      parsed = JSON.parse(text) as MoniSyncStateJson;
    } catch (error) {
      throw moniSyncFailure('webdav-state', `同步基线无法读取：${(error as Error).message}`);
    }
    if (parsed.version !== STATE_VERSION || !Array.isArray(parsed.files) || !Array.isArray(parsed.directories) ||
      !Array.isArray(parsed.deletions) || !Array.isArray(parsed.conflicts)) {
      throw moniSyncFailure('webdav-state', `同步基线的版本或格式不受支持：${parsed.version}`);
    }
    // 基线只对它记录的远程位置有效；服务器地址或远程目录改变后按首次同步处理，不会把本地内容当作远程已删除
    if (parsed.remote !== this.remoteKey) {
      return state;
    }
    state.lastSyncedAt = parsed.lastSyncedAt ?? '';
    for (const file of parsed.files) {
      state.files.set(file.path, new MoniBaselineFile(file.hash, file.etag));
    }
    for (const directory of parsed.directories) {
      state.directories.add(directory);
    }
    for (const deletion of parsed.deletions) {
      state.deletions.set(deletion.path, new MoniDeletionMark(deletion.hash, deletion.etag, deletion.deletedAt));
    }
    for (const conflict of parsed.conflicts) {
      state.conflicts.push(new MoniSyncConflict(conflict.relativePath, conflict.copyPath, conflict.detectedAt));
    }
    return state;
  }

  private async saveState(): Promise<void> {
    const files: MoniBaselineJson[] = [];
    this.state.files.forEach((baseline: MoniBaselineFile, path: string): void => {
      files.push({ path: path, hash: baseline.hash, etag: baseline.etag });
    });
    files.sort((left: MoniBaselineJson, right: MoniBaselineJson): number => left.path.localeCompare(right.path));
    const deletions: MoniDeletionJson[] = [];
    this.state.deletions.forEach((mark: MoniDeletionMark, path: string): void => {
      deletions.push({ path: path, hash: mark.hash, etag: mark.etag, deletedAt: mark.deletedAt });
    });
    deletions.sort((left: MoniDeletionJson, right: MoniDeletionJson): number => left.path.localeCompare(right.path));
    const conflicts: MoniConflictJson[] = this.state.conflicts.map((conflict: MoniSyncConflict): MoniConflictJson => {
      return { relativePath: conflict.relativePath, copyPath: conflict.copyPath, detectedAt: conflict.detectedAt };
    });
    const directories: string[] = Array.from(this.state.directories).sort((left: string, right: string): number =>
      left.localeCompare(right));
    const content: string = JSON.stringify({
      version: STATE_VERSION,
      remote: this.remoteKey,
      lastSyncedAt: this.state.lastSyncedAt,
      files: files,
      directories: directories,
      deletions: deletions,
      conflicts: conflicts
    } as MoniSyncStateJson);
    await this.vault.writeState(STATE_FILE, content);
  }

  // 本设备上次中断时留在远程的临时文件不再参与同步
  private async cleanRemoteTemporaryFiles(temporaryFiles: string[]): Promise<void> {
    const marker: string = `.${this.deviceId}-`;
    for (const path of temporaryFiles) {
      if (!moniEntryName(path).includes(marker)) {
        continue;
      }
      try {
        await this.client.remove(path, false);
      } catch (error) {
        if (!isNotFound(error as Error)) {
          throw error as Error;
        }
      }
    }
  }

  private baselineOf(path: string): MoniBaselineFile | undefined {
    return this.state.files.get(path);
  }

  private localChanged(path: string): boolean {
    const localFile: MoniLocalFile | undefined = this.local.get(path);
    const baseline: MoniBaselineFile | undefined = this.baselineOf(path);
    return localFile === undefined ? baseline !== undefined : baseline === undefined || localFile.hash !== baseline.hash;
  }

  private remoteChanged(path: string): boolean {
    const remoteFile: MoniRemoteFile | undefined = this.remote.get(path);
    const baseline: MoniBaselineFile | undefined = this.baselineOf(path);
    return remoteFile === undefined ? baseline !== undefined : baseline === undefined || remoteFile.etag !== baseline.etag;
  }

  private setBaseline(path: string, hash: string, etag: string): void {
    this.state.files.set(path, new MoniBaselineFile(hash, etag));
    this.state.deletions.delete(path);
  }

  private addDeletion(path: string, baseline: MoniBaselineFile): void {
    this.state.files.delete(path);
    this.state.deletions.set(path, new MoniDeletionMark(baseline.hash, baseline.etag, this.timestamp));
  }

  private recordConflict(path: string, copyPath: string): void {
    this.clearConflict(path);
    this.state.conflicts.push(new MoniSyncConflict(path, copyPath, this.timestamp));
  }

  private clearConflict(path: string): void {
    this.state.conflicts = this.state.conflicts.filter((conflict: MoniSyncConflict): boolean =>
      conflict.relativePath !== path);
  }

  // 远程删除且本地未修改的文件，与远程新增的文件，如果强 ETag 相同就是一次远程重命名
  private async pairRemoteRenames(outcome: MoniSyncOutcome): Promise<void> {
    const removed: Map<string, string[]> = new Map<string, string[]>();
    this.state.files.forEach((baseline: MoniBaselineFile, path: string): void => {
      const localFile: MoniLocalFile | undefined = this.local.get(path);
      if (!this.remote.has(path) && localFile !== undefined && localFile.hash === baseline.hash) {
        pushCandidate(removed, baseline.etag, path);
      }
    });
    const added: Map<string, string[]> = new Map<string, string[]>();
    this.remote.forEach((remoteFile: MoniRemoteFile, path: string): void => {
      // 带删除标记的路径是本机已经删除的文件，它仍然出现在远程时由逐项比较重试删除
      if (!this.state.files.has(path) && !this.local.has(path) && !this.state.deletions.has(path)) {
        pushCandidate(added, remoteFile.etag, path);
      }
    });
    const etags: string[] = Array.from(removed.keys()).sort((left: string, right: string): number =>
      left.localeCompare(right));
    for (const etag of etags) {
      const sources: string[] = removed.get(etag) ?? [];
      const targets: string[] = added.get(etag) ?? [];
      if (sources.length !== 1 || targets.length !== 1) {
        continue;
      }
      const from: string = sources[0];
      const to: string = targets[0];
      const baseline: MoniBaselineFile | undefined = this.baselineOf(from);
      const localFile: MoniLocalFile | undefined = this.local.get(from);
      if (baseline === undefined || localFile === undefined) {
        continue;
      }
      await this.hooks.beforeLocalChange(from);
      await this.vault.rename(from, to);
      this.state.files.delete(from);
      this.setBaseline(to, baseline.hash, etag);
      this.local.delete(from);
      this.local.set(to, new MoniLocalFile(to, localFile.hash, localFile.size, localFile.modifiedAt));
      outcome.renamed += 1;
      outcome.changes.push(new MoniSyncChange('renamed', from, to));
      await this.saveState();
    }
  }

  // 本地删除且远程未修改的文件，与本地新增的文件，如果内容摘要相同就是一次本地重命名
  private async pairLocalRenames(outcome: MoniSyncOutcome): Promise<void> {
    const removed: Map<string, string[]> = new Map<string, string[]>();
    this.state.files.forEach((baseline: MoniBaselineFile, path: string): void => {
      const remoteFile: MoniRemoteFile | undefined = this.remote.get(path);
      if (!this.local.has(path) && remoteFile !== undefined && remoteFile.etag === baseline.etag) {
        pushCandidate(removed, baseline.hash, path);
      }
    });
    const added: Map<string, string[]> = new Map<string, string[]>();
    this.local.forEach((localFile: MoniLocalFile, path: string): void => {
      if (!this.state.files.has(path) && !this.remote.has(path)) {
        pushCandidate(added, localFile.hash, path);
      }
    });
    const hashes: string[] = Array.from(removed.keys()).sort((left: string, right: string): number =>
      left.localeCompare(right));
    for (const hash of hashes) {
      const sources: string[] = removed.get(hash) ?? [];
      const targets: string[] = added.get(hash) ?? [];
      if (sources.length !== 1 || targets.length !== 1) {
        continue;
      }
      const from: string = sources[0];
      const to: string = targets[0];
      const baseline: MoniBaselineFile | undefined = this.baselineOf(from);
      if (baseline === undefined) {
        continue;
      }
      await this.ensureRemoteDirectory(moniParentPath(to));
      try {
        await this.client.move(from, to, false);
      } catch (error) {
        // 重命名期间远程出现了同名文件，交给逐项比较处理
        if (isPrecondition(error as Error)) {
          continue;
        }
        throw error as Error;
      }
      const etag: string = (await this.client.requireStat(to)).etag;
      this.state.files.delete(from);
      this.setBaseline(to, baseline.hash, etag);
      this.remote.delete(from);
      this.remote.set(to, new MoniRemoteFile(to, etag));
      outcome.renamed += 1;
      outcome.changes.push(new MoniSyncChange('renamed', from, to));
      await this.saveState();
    }
  }

  // 逐项判定。只有删除项会在执行前统一计数，超过上限时停止，避免远程目录被清空时误删本地内容
  private plan(forceDeletes: boolean): MoniSyncStep[] {
    const paths: Set<string> = new Set<string>();
    this.local.forEach((_file: MoniLocalFile, path: string): void => {
      paths.add(path);
    });
    this.remote.forEach((_file: MoniRemoteFile, path: string): void => {
      paths.add(path);
    });
    this.state.files.forEach((_baseline: MoniBaselineFile, path: string): void => {
      paths.add(path);
    });
    this.state.deletions.forEach((_mark: MoniDeletionMark, path: string): void => {
      paths.add(path);
    });
    const steps: MoniSyncStep[] = [];
    let deleteLocal: number = 0;
    let deleteRemote: number = 0;
    for (const path of Array.from(paths).sort((left: string, right: string): number => left.localeCompare(right))) {
      const action: string = this.classify(path);
      if (action === ACTION_NONE) {
        continue;
      }
      if (action === ACTION_DELETE_LOCAL) {
        deleteLocal += 1;
      } else if (action === ACTION_DELETE_REMOTE) {
        deleteRemote += 1;
      }
      steps.push(new MoniSyncStep(path, action));
    }
    // 现有文件指这一端与基线都有的文件：它们是另一端可能“已经删除”的候选，新增文件不参与计算
    const limit: number = Math.max(1, Math.floor(this.state.files.size * MASS_DELETE_RATIO));
    if (!forceDeletes && deleteLocal > limit) {
      throw moniSyncFailure('webdav-mass-delete-local',
        `远程目录缺少 ${deleteLocal} 个本地已有的文件，已停止同步，避免误删本地内容。` +
        '如果这些文件确实已在其他设备删除，请点击“仍然删除本地副本”');
    }
    if (!forceDeletes && deleteRemote > limit) {
      throw moniSyncFailure('webdav-mass-delete-remote',
        `本地仓库缺少 ${deleteRemote} 个远程已有的文件，已停止同步，避免误删远程内容。` +
        '如果这些文件确实已在本机删除，请点击“仍然删除远程文件”');
    }
    return steps;
  }

  private classify(path: string): string {
    const localFile: MoniLocalFile | undefined = this.local.get(path);
    const remoteFile: MoniRemoteFile | undefined = this.remote.get(path);
    const baseline: MoniBaselineFile | undefined = this.baselineOf(path);
    const localChanged: boolean = this.localChanged(path);
    const remoteChanged: boolean = this.remoteChanged(path);
    if (localFile !== undefined && remoteFile !== undefined) {
      if (baseline === undefined || (localChanged && remoteChanged)) {
        return ACTION_CONFLICT;
      }
      if (localChanged) {
        return ACTION_UPLOAD;
      }
      return remoteChanged ? ACTION_DOWNLOAD : ACTION_NONE;
    }
    if (localFile !== undefined) {
      if (baseline === undefined) {
        return ACTION_CREATE;
      }
      return localChanged ? ACTION_RESTORE_LOCAL : ACTION_DELETE_LOCAL;
    }
    if (remoteFile !== undefined) {
      if (baseline === undefined) {
        const mark = this.state.deletions.get(path);
        return mark !== undefined && mark.etag === remoteFile.etag ? ACTION_RETRY_DELETE : ACTION_DOWNLOAD_NEW;
      }
      return remoteChanged ? ACTION_RESTORE_REMOTE : ACTION_DELETE_REMOTE;
    }
    return baseline === undefined ? ACTION_NONE : ACTION_FORGET;
  }

  private async execute(step: MoniSyncStep, outcome: MoniSyncOutcome): Promise<void> {
    if (step.action === ACTION_UPLOAD || step.action === ACTION_CREATE || step.action === ACTION_RESTORE_LOCAL) {
      await this.pushFile(step, outcome);
    } else if (step.action === ACTION_DOWNLOAD || step.action === ACTION_DOWNLOAD_NEW ||
      step.action === ACTION_RESTORE_REMOTE || step.action === ACTION_CONFLICT) {
      await this.pullFile(step, outcome);
    } else if (step.action === ACTION_DELETE_LOCAL) {
      await this.deleteLocal(step.relativePath, outcome);
    } else if (step.action === ACTION_DELETE_REMOTE || step.action === ACTION_RETRY_DELETE) {
      await this.deleteRemote(step.relativePath, outcome);
    } else if (step.action === ACTION_FORGET) {
      const baseline: MoniBaselineFile | undefined = this.baselineOf(step.relativePath);
      if (baseline !== undefined) {
        this.addDeletion(step.relativePath, baseline);
        this.clearConflict(step.relativePath);
        await this.saveState();
      }
    }
  }

  // 正文先写入远程临时文件，再移动到最终路径；服务器上不会出现只写了一半的正文
  private async pushFile(step: MoniSyncStep, outcome: MoniSyncOutcome): Promise<void> {
    const path: string = step.relativePath;
    const baseline: MoniBaselineFile | undefined = this.baselineOf(path);
    const copy: string = this.vault.reserveTemporaryPath(path);
    const temporary: string = joinRelative(moniParentPath(path),
      moniTemporaryName(`${moniEntryName(path)}.${this.deviceId}`));
    try {
      await fs.copyFile(this.vault.absolutePath(path), copy);
      const hash: string = await moniFileHash(copy);
      await this.ensureRemoteDirectory(moniParentPath(path));
      await this.client.upload(path, temporary, copy);
      if (step.action === ACTION_UPLOAD && baseline !== undefined) {
        const current: MoniRemoteFile | undefined = await this.client.stat(path);
        // 上传期间远程文件被其他设备修改，放弃本次写入，下一轮按双边修改处理
        if (current === undefined || current.etag !== baseline.etag) {
          await this.discardRemoteTemporary(temporary);
          outcome.deferred = true;
          return;
        }
      }
      try {
        await this.client.move(temporary, path, step.action !== ACTION_CREATE);
      } catch (error) {
        if (isPrecondition(error as Error)) {
          await this.discardRemoteTemporary(temporary);
          outcome.deferred = true;
          return;
        }
        throw error as Error;
      }
      const etag: string = (await this.client.requireStat(path)).etag;
      this.setBaseline(path, hash, etag);
      if (step.action === ACTION_RESTORE_LOCAL) {
        this.recordConflict(path, path);
      } else {
        this.clearConflict(path);
      }
      outcome.pushed += 1;
      await this.saveState();
    } finally {
      this.vault.discardTemporary(copy);
    }
  }

  private async discardRemoteTemporary(temporary: string): Promise<void> {
    try {
      await this.client.remove(temporary, false);
    } catch (error) {
      if (!isNotFound(error as Error)) {
        throw error as Error;
      }
    }
  }

  private async ensureRemoteDirectory(directory: string): Promise<void> {
    if (directory.length === 0 || this.remoteDirectories.has(directory)) {
      return;
    }
    await this.ensureRemoteDirectory(moniParentPath(directory));
    await this.client.makeCollection(directory);
    this.remoteDirectories.add(directory);
    this.state.directories.add(directory);
  }

  private async pullFile(step: MoniSyncStep, outcome: MoniSyncOutcome): Promise<void> {
    const path: string = step.relativePath;
    const localFile: MoniLocalFile | undefined = this.local.get(path);
    const temporaryPath: string = this.vault.reserveTemporaryPath(path);
    try {
      const etag: string = await this.client.download(path, temporaryPath);
      const hash: string = await moniFileHash(temporaryPath);
      const creating: boolean = step.action === ACTION_DOWNLOAD_NEW || step.action === ACTION_RESTORE_REMOTE;
      if (!creating && localFile !== undefined && localFile.hash === hash) {
        this.setBaseline(path, hash, etag);
        if (step.action !== ACTION_CONFLICT) {
          this.clearConflict(path);
        }
        await this.saveState();
        return;
      }
      await this.hooks.beforeLocalChange(path);
      // 冲突记录先于远程版本的落盘写入基线，中断后再次执行时复用同一份冲突副本
      let newConflict: boolean = false;
      if (step.action === ACTION_CONFLICT && localFile !== undefined) {
        const copyPath: string = await this.writeConflictCopy(path, localFile.hash);
        newConflict = !hasConflict(this.state, path, copyPath);
        this.recordConflict(path, copyPath);
        await this.saveState();
      }
      const content: string = moniIsNote(path) ? await fs.readText(temporaryPath) : '';
      const expected: string = creating || localFile === undefined ? '' : localFile.hash;
      const replaced: boolean = this.vault.commitTemporary(path, temporaryPath, expected, hash, (): void => {
        if (this.hooks.isActiveNote(path)) {
          this.hooks.replaceActiveDraft(path, content);
        }
      });
      if (!replaced) {
        outcome.deferred = true;
        return;
      }
      this.setBaseline(path, hash, etag);
      if (step.action === ACTION_RESTORE_REMOTE) {
        this.recordConflict(path, path);
        newConflict = true;
      } else if (step.action !== ACTION_CONFLICT) {
        this.clearConflict(path);
      }
      if (newConflict) {
        outcome.conflicts += 1;
      }
      outcome.pulled += 1;
      outcome.changes.push(new MoniSyncChange('replaced', path, ''));
      await this.saveState();
    } finally {
      this.vault.discardTemporary(temporaryPath);
    }
  }

  // 先保存本地内容，再写入远程版本；中断后再次执行时复用已有的副本
  private async writeConflictCopy(path: string, localHash: string): Promise<string> {
    const existing: MoniSyncConflict | undefined = this.state.conflicts.find((conflict: MoniSyncConflict): boolean =>
      conflict.relativePath === path && conflict.copyPath !== path);
    if (existing !== undefined && this.vault.exists(existing.copyPath) &&
      (await moniFileHash(this.vault.absolutePath(existing.copyPath))) === localHash) {
      return existing.copyPath;
    }
    const copyPath: string = conflictPath(path, this.deviceId);
    await this.vault.copyFile(path, copyPath);
    return copyPath;
  }

  private async deleteLocal(path: string, outcome: MoniSyncOutcome): Promise<void> {
    const baseline: MoniBaselineFile | undefined = this.baselineOf(path);
    if (baseline === undefined) {
      return;
    }
    await this.hooks.beforeLocalChange(path);
    try {
      await this.vault.deleteFile(path);
    } catch (error) {
      if (!moniIsMissing(error as Error)) {
        throw error as Error;
      }
    }
    this.addDeletion(path, baseline);
    this.clearConflict(path);
    outcome.deletedLocal += 1;
    outcome.changes.push(new MoniSyncChange('deleted', path, ''));
    await this.saveState();
  }

  private async deleteRemote(path: string, outcome: MoniSyncOutcome): Promise<void> {
    const baseline: MoniBaselineFile | undefined = this.baselineOf(path);
    try {
      await this.client.remove(path, false);
    } catch (error) {
      if (!isNotFound(error as Error)) {
        throw error as Error;
      }
    }
    outcome.deletedRemote += 1;
    if (baseline !== undefined) {
      this.addDeletion(path, baseline);
      this.clearConflict(path);
      await this.saveState();
    }
  }

  // 文件处理之前创建目录：远程新增的目录在本地建立，本地新增的目录在远程建立
  private async openDirectories(): Promise<void> {
    const directories: string[] = this.sortedDirectories(false);
    for (const directory of directories) {
      const localPresent: boolean = this.localDirectories.has(directory);
      const remotePresent: boolean = this.remoteDirectories.has(directory);
      if (localPresent && remotePresent) {
        this.state.directories.add(directory);
      } else if (!localPresent && remotePresent) {
        await this.vault.ensureDirectory(directory);
        this.localDirectories.add(directory);
        this.state.directories.add(directory);
      } else if (localPresent && !remotePresent && !this.state.directories.has(directory)) {
        await this.ensureRemoteDirectory(directory);
      }
    }
  }

  // 文件处理之后删除目录：另一端已删除且本地为空时删除本地目录，本地已删除且远程为空时删除远程目录
  private async closeDirectories(): Promise<void> {
    const directories: string[] = this.sortedDirectories(true);
    for (const directory of directories) {
      if (!this.state.directories.has(directory)) {
        continue;
      }
      const localPresent: boolean = this.vault.directoryExists(directory);
      const remotePresent: boolean = this.remoteDirectories.has(directory);
      if (localPresent && !remotePresent) {
        if (this.vault.isDirectoryEmpty(directory)) {
          await this.vault.deleteDirectory(directory);
          this.state.directories.delete(directory);
        }
      } else if (!localPresent && remotePresent) {
        const children: string[] | undefined = await this.client.children(directory);
        if (children !== undefined && children.length === 0) {
          await this.client.remove(directory, true);
          this.remoteDirectories.delete(directory);
          this.state.directories.delete(directory);
        }
      } else if (!localPresent && !remotePresent) {
        this.state.directories.delete(directory);
      }
    }
  }

  private sortedDirectories(deepestFirst: boolean): string[] {
    const directories: Set<string> = new Set<string>();
    this.localDirectories.forEach((directory: string): void => {
      directories.add(directory);
    });
    this.remoteDirectories.forEach((directory: string): void => {
      directories.add(directory);
    });
    this.state.directories.forEach((directory: string): void => {
      directories.add(directory);
    });
    const order: number = deepestFirst ? -1 : 1;
    return Array.from(directories).sort((left: string, right: string): number => {
      const depth: number = left.split('/').length - right.split('/').length;
      if (depth !== 0) {
        return order * depth;
      }
      return left.localeCompare(right);
    });
  }

  private forgetExpiredDeletions(): void {
    const now: number = Date.now();
    const expired: string[] = [];
    this.state.deletions.forEach((mark: MoniDeletionMark, path: string): void => {
      if (now - Date.parse(mark.deletedAt) > DELETION_RETENTION_MS) {
        expired.push(path);
      }
    });
    for (const path of expired) {
      this.state.deletions.delete(path);
    }
  }
}

function pushCandidate(candidates: Map<string, string[]>, key: string, path: string): void {
  const paths: string[] | undefined = candidates.get(key);
  if (paths === undefined) {
    candidates.set(key, [path]);
  } else {
    paths.push(path);
  }
}

// 冲突副本与原文件放在同一目录，名称包含原文件名、设备标识与唯一序号
function conflictPath(path: string, deviceId: string): string {
  const name: string = moniEntryName(path);
  const separator: number = name.lastIndexOf('.');
  const stem: string = separator > 0 ? name.substring(0, separator) : name;
  const extension: string = separator > 0 ? name.substring(separator) : '';
  const identifier: string = util.generateRandomUUID(true).replace(/-/g, '').substring(0, 8);
  const copyName: string = `${stem}.sync-conflict-${deviceId}-${identifier}${extension}`;
  const parent: string = moniParentPath(path);
  return parent.length > 0 ? `${parent}/${copyName}` : copyName;
}
