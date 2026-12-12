// 仓库内的一个条目：笔记、附件或目录
export class MoniVaultEntry {
  relativePath: string;
  size: number;
  modifiedAt: number;
  directory: boolean;

  constructor(relativePath: string, size: number, modifiedAt: number, directory: boolean) {
    this.relativePath = relativePath;
    this.size = size;
    this.modifiedAt = modifiedAt;
    this.directory = directory;
  }
}

export class MoniLocalFile {
  relativePath: string;
  hash: string;
  size: number;
  modifiedAt: number;

  constructor(relativePath: string, hash: string, size: number, modifiedAt: number) {
    this.relativePath = relativePath;
    this.hash = hash;
    this.size = size;
    this.modifiedAt = modifiedAt;
  }
}

// 某一时刻仓库内全部文件的内容摘要与全部目录
export class MoniSnapshot {
  files: Map<string, MoniLocalFile>;
  directories: string[];

  constructor(files: Map<string, MoniLocalFile>, directories: string[]) {
    this.files = files;
    this.directories = directories;
  }
}

export class MoniRemoteFile {
  relativePath: string;
  etag: string;

  constructor(relativePath: string, etag: string) {
    this.relativePath = relativePath;
    this.etag = etag;
  }
}

// 远程目录在某一时刻的完整内容；枚举没有完成时不会产生这个结果
export class MoniRemoteListing {
  files: Map<string, MoniRemoteFile>;
  collections: string[];
  temporaryFiles: string[];

  constructor(files: Map<string, MoniRemoteFile>, collections: string[], temporaryFiles: string[]) {
    this.files = files;
    this.collections = collections;
    this.temporaryFiles = temporaryFiles;
  }
}

export class MoniSyncProfile {
  serverUrl: string;
  remoteDirectory: string;
  username: string;
  allowCleartext: boolean;

  constructor(serverUrl: string, remoteDirectory: string, username: string, allowCleartext: boolean) {
    this.serverUrl = serverUrl;
    this.remoteDirectory = remoteDirectory;
    this.username = username;
    this.allowCleartext = allowCleartext;
  }
}

export class MoniSyncProgress {
  stage: string;
  completed: number;
  total: number;
  currentPath: string;

  constructor(stage: string, completed: number, total: number, currentPath: string) {
    this.stage = stage;
    this.completed = completed;
    this.total = total;
    this.currentPath = currentPath;
  }
}

export class MoniSyncConflict {
  relativePath: string;
  copyPath: string;
  detectedAt: string;

  constructor(relativePath: string, copyPath: string, detectedAt: string) {
    this.relativePath = relativePath;
    this.copyPath = copyPath;
    this.detectedAt = detectedAt;
  }
}

// 同步失败的原因。网络、认证与服务器问题都带具体路径与阶段，界面直接显示这条原因。
// 原因同时保存在可枚举字段里：错误对象的 message 不可枚举，经过状态复制会丢失
export class MoniSyncFailure extends Error {
  code: string;
  reason: string;
  occurredAt: string;

  constructor(code: string, message: string, occurredAt: string) {
    super(message);
    this.code = code;
    this.reason = message;
    this.occurredAt = occurredAt;
  }
}

// 同步对本地仓库做的一次改动，界面据此刷新笔记列表与正在编辑的正文
export class MoniSyncChange {
  kind: string;
  relativePath: string;
  targetPath: string;

  constructor(kind: string, relativePath: string, targetPath: string) {
    this.kind = kind;
    this.relativePath = relativePath;
    this.targetPath = targetPath;
  }
}

export class MoniSyncOutcome {
  pushed: number = 0;
  pulled: number = 0;
  deletedLocal: number = 0;
  deletedRemote: number = 0;
  renamed: number = 0;
  conflicts: number = 0;
  deferred: boolean = false;
  changes: MoniSyncChange[] = [];
  pendingConflicts: MoniSyncConflict[] = [];
}

// 同步页展示的状态。每次变化都产生新的对象
export class MoniSyncStatus {
  configured: boolean = false;
  state: string = 'unconfigured';
  lastSyncedAt: string = '';
  summary: string = '';
  failure: MoniSyncFailure | undefined = undefined;
  conflicts: MoniSyncConflict[] = [];
}

// 同步引擎访问编辑器的入口：同步不会读取或替换尚未保存的正文
export class MoniSyncHooks {
  progress: (progress: MoniSyncProgress) => void = (_progress: MoniSyncProgress): void => {};
  flushDraft: () => Promise<void> = async (): Promise<void> => {};
  beforeLocalChange: (relativePath: string) => Promise<void> = async (_relativePath: string): Promise<void> => {};
  isActiveNote: (relativePath: string) => boolean = (_relativePath: string): boolean => false;
  replaceActiveDraft: (relativePath: string, content: string) => void = (_relativePath: string, _content: string): void => {};
}
