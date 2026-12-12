import { common } from '@kit.AbilityKit';
import { fileIo as fs } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import { MoniNote, MoniSeedNote } from '../model/MoniModels';
import { MoniLocalFile, MoniSnapshot, MoniVaultEntry } from '../model/MoniSyncModels';
import { TEMPORARY_SUFFIX, moniEntryName, moniFileHash, moniFileSyncHash, moniIsInternalName, moniIsMissing,
  moniIsNote, moniNoteTitle, moniParentPath, moniTemporaryName, moniTextBytes, moniValidatePath,
  moniValidateVisiblePath } from './MoniPaths';

const MAX_IMPORT_BYTES: number = 16 * 1024 * 1024;
const HASH_BATCH: number = 8;
const STATE_DIRECTORY: string = '.moninote';
const SEED_NOTES: MoniSeedNote[] = [
  new MoniSeedNote('onboarding/welcome.md', '欢迎来到苗圃.md'),
  new MoniSeedNote('onboarding/reading.md', '阅读角落/阅读清单.md'),
  new MoniSeedNote('onboarding/daily.md', '阅读角落/每日一页.md'),
  new MoniSeedNote('onboarding/moni-notes.md', '项目手记/Moni Notes.md'),
  new MoniSeedNote('onboarding/markdown-guide.md', '项目手记/Markdown 小指南.md')
];

class MoniCachedNote {
  modifiedAt: number;
  size: number;
  content: string;

  constructor(modifiedAt: number, size: number, content: string) {
    this.modifiedAt = modifiedAt;
    this.size = size;
    this.content = content;
  }
}

class MoniCachedHash {
  size: number;
  modifiedAt: number;
  hash: string;

  constructor(size: number, modifiedAt: number, hash: string) {
    this.size = size;
    this.modifiedAt = modifiedAt;
    this.hash = hash;
  }
}

export class MoniVault {
  private root: string = '';
  private context: common.UIAbilityContext | undefined = undefined;
  private readonly cache: Map<string, MoniCachedNote> = new Map<string, MoniCachedNote>();
  private readonly hashes: Map<string, MoniCachedHash> = new Map<string, MoniCachedHash>();

  async initialize(context: common.UIAbilityContext): Promise<void> {
    this.context = context;
    this.root = `${context.filesDir}/workspaces/本地仓库`;
    if (!fs.accessSync(this.root)) {
      fs.mkdirSync(this.root, true);
    }
    this.sweepTemporaryFiles(this.root);
  }

  // 上一次运行中断时留下的临时文件没有对应的写入操作，启动时清除
  private sweepTemporaryFiles(directory: string): void {
    for (const name of fs.listFileSync(directory)) {
      if (name.startsWith('.')) {
        continue;
      }
      const absolutePath: string = `${directory}/${name}`;
      if (name.endsWith(TEMPORARY_SUFFIX)) {
        fs.unlinkSync(absolutePath);
      } else if (fs.statSync(absolutePath).isDirectory()) {
        this.sweepTemporaryFiles(absolutePath);
      }
    }
  }

  // 只有从未写入过内容的仓库才写入新手笔记，删除新手笔记后不会再生成
  async seedIfFresh(): Promise<boolean> {
    const entries: MoniVaultEntry[] = await this.entries();
    if (entries.length > 0) {
      return false;
    }
    const context: common.UIAbilityContext = this.requireContext();
    for (const seed of SEED_NOTES) {
      const bytes: Uint8Array = await context.resourceManager.getRawFileContent(seed.source);
      await this.writeBytes(seed.destination, bytes);
    }
    return true;
  }

  // 仓库内容恰好是随包新手笔记且每一篇都没有改动，用于识别“全新安装后连接已有远程仓库”
  async isPristineSeed(): Promise<boolean> {
    const entries: MoniVaultEntry[] = await this.entries();
    const files: MoniVaultEntry[] = entries.filter((entry: MoniVaultEntry): boolean => !entry.directory);
    if (files.length !== SEED_NOTES.length) {
      return false;
    }
    const context: common.UIAbilityContext = this.requireContext();
    for (const seed of SEED_NOTES) {
      const entry: MoniVaultEntry | undefined = files.find((candidate: MoniVaultEntry): boolean =>
        candidate.relativePath === seed.destination);
      if (entry === undefined) {
        return false;
      }
      const bytes: Uint8Array = await context.resourceManager.getRawFileContent(seed.source);
      const bundled: string = util.TextDecoder.create('utf-8').decodeToString(bytes);
      if (await this.readText(seed.destination) !== bundled) {
        return false;
      }
    }
    return true;
  }

  // 移除新手笔记与它们的目录，目录按由深到浅的顺序删除
  async removeSeedNotes(): Promise<void> {
    const entries: MoniVaultEntry[] = await this.entries();
    for (const entry of entries) {
      if (!entry.directory) {
        try {
          await this.deleteFile(entry.relativePath);
        } catch (error) {
          if (!moniIsMissing(error as Error)) {
            throw error as Error;
          }
        }
      }
    }
    const directories: MoniVaultEntry[] = entries.filter((entry: MoniVaultEntry): boolean => entry.directory)
      .sort((left: MoniVaultEntry, right: MoniVaultEntry): number =>
        right.relativePath.split('/').length - left.relativePath.split('/').length);
    for (const directory of directories) {
      if (fs.accessSync(this.absolutePath(directory.relativePath)) &&
        fs.listFileSync(this.absolutePath(directory.relativePath)).length === 0) {
        await this.deleteDirectory(directory.relativePath);
      }
    }
  }

  private requireContext(): common.UIAbilityContext {
    if (this.context === undefined) {
      throw new Error('笔记工作区尚未初始化');
    }
    return this.context;
  }

  absolutePath(relativePath: string): string {
    moniValidateVisiblePath(relativePath);
    return `${this.root}/${relativePath}`;
  }

  async entries(): Promise<MoniVaultEntry[]> {
    const output: MoniVaultEntry[] = [];
    await this.collect(this.root, output);
    output.sort((left: MoniVaultEntry, right: MoniVaultEntry): number =>
      left.relativePath.localeCompare(right.relativePath));
    return output;
  }

  private async collect(directory: string, output: MoniVaultEntry[]): Promise<void> {
    const names: string[] = await fs.listFile(directory);
    for (const name of names) {
      if (moniIsInternalName(name)) {
        continue;
      }
      const absolutePath: string = `${directory}/${name}`;
      const stat: fs.Stat = await fs.stat(absolutePath);
      const relativePath: string = absolutePath.substring(this.root.length + 1);
      if (stat.isDirectory()) {
        output.push(new MoniVaultEntry(relativePath, 0, stat.mtime, true));
        await this.collect(absolutePath, output);
      } else if (stat.isFile()) {
        output.push(new MoniVaultEntry(relativePath, stat.size, stat.mtime, false));
      }
    }
  }

  // 扫描期间被删除的文件不再属于仓库内容，摘要记为空字符串
  private async scannedHash(entry: MoniVaultEntry): Promise<string> {
    try {
      return await moniFileHash(this.absolutePath(entry.relativePath));
    } catch (error) {
      if (moniIsMissing(error as Error)) {
        return '';
      }
      throw error as Error;
    }
  }

  // 大小与修改时间都没有变化的文件沿用上次的摘要；应用自身的写入直接记录准确摘要
  private async entryHash(entry: MoniVaultEntry): Promise<string> {
    const cached: MoniCachedHash | undefined = this.hashes.get(entry.relativePath);
    if (cached !== undefined && cached.size === entry.size && cached.modifiedAt === entry.modifiedAt) {
      return cached.hash;
    }
    const hash: string = await this.scannedHash(entry);
    if (hash.length > 0) {
      this.hashes.set(entry.relativePath, new MoniCachedHash(entry.size, entry.modifiedAt, hash));
    } else {
      this.hashes.delete(entry.relativePath);
    }
    return hash;
  }

  private async rememberHash(relativePath: string, hash: string): Promise<void> {
    const stat: fs.Stat = await fs.stat(this.absolutePath(relativePath));
    this.hashes.set(relativePath, new MoniCachedHash(stat.size, stat.mtime, hash));
  }

  async snapshot(): Promise<MoniSnapshot> {
    const files: Map<string, MoniLocalFile> = new Map<string, MoniLocalFile>();
    const directories: string[] = [];
    const pending: MoniVaultEntry[] = (await this.entries()).filter((entry: MoniVaultEntry): boolean => {
      if (entry.directory) {
        directories.push(entry.relativePath);
      }
      return !entry.directory;
    });
    for (let index: number = 0; index < pending.length; index += HASH_BATCH) {
      const batch: MoniVaultEntry[] = pending.slice(index, index + HASH_BATCH);
      const hashes: string[] = await Promise.all(batch.map((entry: MoniVaultEntry): Promise<string> =>
        this.entryHash(entry)));
      batch.forEach((entry: MoniVaultEntry, position: number): void => {
        if (hashes[position].length > 0) {
          files.set(entry.relativePath, new MoniLocalFile(entry.relativePath, hashes[position], entry.size,
            entry.modifiedAt));
        }
      });
    }
    return new MoniSnapshot(files, directories);
  }

  async readText(relativePath: string): Promise<string> {
    const absolutePath: string = this.absolutePath(relativePath);
    const stat: fs.Stat = await fs.stat(absolutePath);
    const cached: MoniCachedNote | undefined = this.cache.get(relativePath);
    if (cached !== undefined && cached.modifiedAt === stat.mtime && cached.size === stat.size) {
      return cached.content;
    }
    const content: string = await fs.readText(absolutePath);
    this.cache.set(relativePath, new MoniCachedNote(stat.mtime, stat.size, content));
    return content;
  }

  async listNotes(): Promise<MoniNote[]> {
    const notes: MoniNote[] = [];
    const entries: MoniVaultEntry[] = await this.entries();
    for (const entry of entries) {
      if (!entry.directory && moniIsNote(entry.relativePath)) {
        const content: string = await this.readText(entry.relativePath);
        notes.push(new MoniNote(entry.relativePath, moniNoteTitle(entry.relativePath), content, entry.size,
          entry.modifiedAt));
      }
    }
    return notes;
  }

  private async ensureDirectoryPath(relativeDirectory: string): Promise<void> {
    if (relativeDirectory.length > 0) {
      const absolutePath: string = this.absolutePath(relativeDirectory);
      if (!fs.accessSync(absolutePath)) {
        fs.mkdirSync(absolutePath, true);
      }
    }
  }

  private async writeAbsolute(absolutePath: string, bytes: Uint8Array): Promise<void> {
    const file: fs.File = await fs.open(absolutePath, fs.OpenMode.READ_WRITE | fs.OpenMode.CREATE | fs.OpenMode.TRUNC);
    try {
      if (bytes.byteLength > 0) {
        await fs.write(file.fd, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
      }
      await fs.fsync(file.fd);
    } finally {
      await fs.close(file);
    }
  }

  // 同步基线保存在仓库内部的点号目录，笔记列表与同步都不读取它
  private statePath(name: string): string {
    const directory: string = `${this.root}/${STATE_DIRECTORY}`;
    if (!fs.accessSync(directory)) {
      fs.mkdirSync(directory, true);
    }
    return `${directory}/${name}`;
  }

  async readState(name: string): Promise<string | undefined> {
    const destination: string = this.statePath(name);
    if (!fs.accessSync(destination)) {
      return undefined;
    }
    return fs.readText(destination);
  }

  async writeState(name: string, content: string): Promise<void> {
    const destination: string = this.statePath(name);
    const temporaryPath: string = `${destination}${moniTemporaryName('state')}`;
    await this.writeAbsolute(temporaryPath, moniTextBytes(content));
    await fs.rename(temporaryPath, destination);
  }

  async writeBytes(relativePath: string, bytes: Uint8Array): Promise<void> {
    const destination: string = this.absolutePath(relativePath);
    await this.ensureDirectoryPath(moniParentPath(relativePath));
    const temporaryPath: string = this.reserveTemporaryPath(relativePath);
    await this.writeAbsolute(temporaryPath, bytes);
    const hash: string = await moniFileHash(temporaryPath);
    await fs.rename(temporaryPath, destination);
    this.cache.delete(relativePath);
    await this.rememberHash(relativePath, hash);
  }

  async writeText(relativePath: string, content: string): Promise<void> {
    const bytes: Uint8Array = moniTextBytes(content);
    await this.writeBytes(relativePath, bytes);
    const stat: fs.Stat = await fs.stat(this.absolutePath(relativePath));
    this.cache.set(relativePath, new MoniCachedNote(stat.mtime, stat.size, content));
  }

  // 下载内容先落到仓库内的临时文件，由这里决定是否替换
  reserveTemporaryPath(relativePath: string): string {
    moniValidateVisiblePath(relativePath);
    const directory: string = moniParentPath(relativePath);
    const absoluteDirectory: string = directory.length > 0 ? `${this.root}/${directory}` : this.root;
    if (!fs.accessSync(absoluteDirectory)) {
      fs.mkdirSync(absoluteDirectory, true);
    }
    return `${absoluteDirectory}/${moniTemporaryName(moniEntryName(relativePath))}`;
  }

  // 本地文件仍是扫描时的内容时才替换；检查、通知与替换之间没有异步操作，编辑器不会写入过期正文
  commitTemporary(relativePath: string, temporaryPath: string, expectedHash: string, contentHash: string,
    beforeReplace: () => void): boolean {
    const destination: string = this.absolutePath(relativePath);
    const present: boolean = fs.accessSync(destination);
    const unchanged: boolean = present && expectedHash.length > 0 && moniFileSyncHash(destination) === expectedHash;
    const stillAbsent: boolean = !present && expectedHash.length === 0;
    if (!unchanged && !stillAbsent) {
      fs.unlinkSync(temporaryPath);
      return false;
    }
    beforeReplace();
    fs.renameSync(temporaryPath, destination);
    this.cache.delete(relativePath);
    const stat: fs.Stat = fs.statSync(destination);
    this.hashes.set(relativePath, new MoniCachedHash(stat.size, stat.mtime, contentHash));
    return true;
  }

  discardTemporary(temporaryPath: string): void {
    if (fs.accessSync(temporaryPath)) {
      fs.unlinkSync(temporaryPath);
    }
  }

  async ensureDirectory(relativePath: string): Promise<void> {
    await this.ensureDirectoryPath(relativePath);
  }

  async deleteFile(relativePath: string): Promise<void> {
    await fs.unlink(this.absolutePath(relativePath));
    this.cache.delete(relativePath);
    this.hashes.delete(relativePath);
  }

  // 删除目录与其中全部内容
  async deleteDirectory(relativePath: string): Promise<void> {
    await fs.rmdir(this.absolutePath(relativePath));
    const prefix: string = `${relativePath}/`;
    this.cache.forEach((_note: MoniCachedNote, path: string): void => {
      if (path.startsWith(prefix)) {
        this.cache.delete(path);
        this.hashes.delete(path);
      }
    });
  }

  exists(relativePath: string): boolean {
    return fs.accessSync(this.absolutePath(relativePath));
  }

  directoryExists(relativePath: string): boolean {
    return this.exists(relativePath);
  }

  // 只剩内部临时文件的目录视为空目录
  isDirectoryEmpty(relativePath: string): boolean {
    const names: string[] = fs.listFileSync(this.absolutePath(relativePath));
    return names.every((name: string): boolean => moniIsInternalName(name));
  }

  // 冲突副本保留本地文件的完整内容
  async copyFile(from: string, to: string): Promise<void> {
    await this.ensureDirectoryPath(moniParentPath(to));
    await fs.copyFile(this.absolutePath(from), this.absolutePath(to));
  }

  async rename(from: string, to: string): Promise<void> {
    const source: string = this.absolutePath(from);
    const destination: string = this.absolutePath(to);
    await this.ensureDirectoryPath(moniParentPath(to));
    await fs.rename(source, destination);
    const cached: MoniCachedNote | undefined = this.cache.get(from);
    this.cache.delete(from);
    if (cached !== undefined) {
      this.cache.set(to, cached);
    }
    const hash: MoniCachedHash | undefined = this.hashes.get(from);
    this.hashes.delete(from);
    if (hash !== undefined) {
      this.hashes.set(to, hash);
    }
  }

  async createNote(location: string, currentPath: string): Promise<MoniNote> {
    let directory: string = '';
    const parent: string = moniParentPath(currentPath);
    if (location === 'current') {
      directory = parent;
    }
    let index: number = 1;
    let title: string = '未命名笔记';
    while (fs.accessSync(this.absolutePath(directory.length > 0 ? `${directory}/${title}.md` : `${title}.md`))) {
      index += 1;
      title = `未命名笔记 ${index}`;
    }
    const relativePath: string = directory.length > 0 ? `${directory}/${title}.md` : `${title}.md`;
    const content: string = `# ${title}\n\n从这里开始记录。\n`;
    await this.writeText(relativePath, content);
    const stat: fs.Stat = await fs.stat(this.absolutePath(relativePath));
    return new MoniNote(relativePath, title, content, stat.size, stat.mtime);
  }

  async save(note: MoniNote, content: string): Promise<void> {
    await this.writeText(note.relativePath, content);
  }

  async delete(note: MoniNote): Promise<void> {
    await this.deleteFile(note.relativePath);
  }

  private availableRootPath(title: string): string {
    let candidate: string = `${title}.md`;
    let index: number = 1;
    while (fs.accessSync(`${this.root}/${candidate}`)) {
      index += 1;
      candidate = `${title} ${index}.md`;
    }
    return candidate;
  }

  // 导入的笔记保留原文件名；根目录已有同名笔记时在文件名后追加序号
  async importNote(uri: string, title: string): Promise<MoniNote> {
    const content: string = await this.readPickedText(uri);
    const relativePath: string = this.availableRootPath(title);
    await this.writeText(relativePath, content);
    const stat: fs.Stat = await fs.stat(this.absolutePath(relativePath));
    return new MoniNote(relativePath, moniNoteTitle(relativePath), content, stat.size, stat.mtime);
  }

  private async readPickedText(uri: string): Promise<string> {
    const file: fs.File = await fs.open(uri, fs.OpenMode.READ_ONLY);
    try {
      const stat: fs.Stat = await fs.stat(file.fd);
      if (stat.size > MAX_IMPORT_BYTES) {
        throw new Error('单个 Markdown 文件不能超过 16 MB');
      }
      const bytes: Uint8Array = new Uint8Array(stat.size);
      let offset: number = 0;
      while (offset < stat.size) {
        const chunk: ArrayBuffer = new ArrayBuffer(Math.min(1024 * 1024, stat.size - offset));
        const readLength: number = await fs.read(file.fd, chunk, { length: chunk.byteLength });
        if (readLength <= 0) {
          throw new Error('读取所选 Markdown 文件失败');
        }
        bytes.set(new Uint8Array(chunk, 0, readLength), offset);
        offset += readLength;
      }
      return util.TextDecoder.create('utf-8').decodeToString(bytes);
    } finally {
      await fs.close(file);
    }
  }

  async exportNote(note: MoniNote, uri: string): Promise<void> {
    await this.writeAbsolute(uri, moniTextBytes(note.content));
  }
}

export const moniVault: MoniVault = new MoniVault();
