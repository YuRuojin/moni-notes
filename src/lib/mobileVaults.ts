import {
  createDir,
  createNewFile,
  exists,
  openReadFileStream,
  openWriteFileStream,
  readDir,
  removeDirAll,
  removeFile,
  type PickedDirectory,
  type VnidropFsPath,
  type AndroidFsUri,
  type IosFsUri,
} from '@vnidrop/tauri-plugin-fs';
import {
  create as createLocalFile,
  exists as localExists,
  mkdir as createLocalDirectory,
  readDir as readLocalDirectory,
  remove as removeLocalEntry,
  stat as localStat,
} from '@tauri-apps/plugin-fs';
import { vaultApi, failureMessage } from './vaultApi';
import { isMobilePlatform } from './platform';
import { showNotice } from './notify';

const LINKS_KEY = 'moni-notes.mobileExternalLinks.v1';

interface ExternalLink {
  localPath: string;
  location: Exclude<PickedDirectory, string>;
  exportLocalFirst?: boolean;
}

type DirectoryEntry = {
  name: string;
  type: 'Dir' | 'File';
  uri: VnidropFsPath;
  byteLength?: number;
  lastModified: Date;
  mimeType?: string;
};

function readLinks(): Record<string, ExternalLink> {
  const text = localStorage.getItem(LINKS_KEY);
  if (!text) return {};
  const value = JSON.parse(text) as unknown;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('移动端外部目录关联格式无效。');
  return value as Record<string, ExternalLink>;
}

export function mobileExternalLink(vaultId: string) {
  return readLinks()[vaultId] ?? null;
}

export function linkMobileExternal(vaultId: string, localPath: string, location: Exclude<PickedDirectory, string>, exportLocalFirst = false) {
  const links = readLinks();
  links[vaultId] = { localPath, location, exportLocalFirst };
  localStorage.setItem(LINKS_KEY, JSON.stringify(links));
}

function localChild(parent: string, name: string) {
  return `${parent.replace(/[\\/]+$/, '')}/${name}`;
}

async function pathExists(path: VnidropFsPath) {
  return typeof path === 'string' ? localExists(path) : exists(path);
}

async function removeEntry(entry: DirectoryEntry) {
  if (typeof entry.uri === 'string') {
    await removeLocalEntry(entry.uri, { recursive: entry.type === 'Dir' });
    return;
  }
  if (entry.type === 'Dir') await removeDirAll(entry.uri);
  else await removeFile(entry.uri);
}

function isAndroidUri(path: VnidropFsPath): path is AndroidFsUri {
  return typeof path === 'object' && path !== null && 'documentTopTreeUri' in path;
}

function isIosUri(path: VnidropFsPath): path is IosFsUri {
  return typeof path === 'object' && path !== null && 'bookmarkId' in path;
}

async function makeDirectory(parent: VnidropFsPath, name: string): Promise<VnidropFsPath> {
  if (typeof parent === 'string') {
    const path = localChild(parent, name);
    await createLocalDirectory(path);
    return path;
  }
  if (isAndroidUri(parent)) return createDir(parent, name);
  if (isIosUri(parent)) return createDir(parent, name);
  throw new Error('目录 URI 缺少平台标识。');
}

async function makeFile(parent: VnidropFsPath, name: string, mimeType: string): Promise<VnidropFsPath> {
  if (typeof parent === 'string') {
    const path = localChild(parent, name);
    const file = await createLocalFile(path);
    await file.close();
    return path;
  }
  if (isAndroidUri(parent)) return createNewFile(parent, name, mimeType);
  if (isIosUri(parent)) return createNewFile(parent, name, mimeType);
  throw new Error('文件 URI 缺少平台标识。');
}

async function entries(path: VnidropFsPath): Promise<DirectoryEntry[]> {
  if (typeof path === 'string') {
    const result = await readLocalDirectory(path);
    return Promise.all(result.map(async (entry) => {
      if (!entry.name || entry.isSymlink) throw new Error('私有目录包含无法读取的条目。');
      const uri = localChild(path, entry.name);
      const metadata = await localStat(uri);
      return {
        name: entry.name,
        type: entry.isDirectory ? 'Dir' : 'File',
        uri,
        byteLength: metadata.size,
        lastModified: metadata.mtime ?? new Date(0),
      };
    }));
  }
  const result = await readDir(path);
  return result.map((entry) => {
    if (!('type' in entry) || !('uri' in entry) || typeof entry.name !== 'string') throw new Error('目录条目缺少类型或 URI。');
    if (entry.type !== 'Dir' && entry.type !== 'File') throw new Error('目录条目类型无效。');
    return entry as DirectoryEntry;
  });
}

function unchanged(source: DirectoryEntry, target: DirectoryEntry) {
  return source.byteLength === target.byteLength && new Date(source.lastModified).getTime() === new Date(target.lastModified).getTime();
}

async function copyFile(source: DirectoryEntry, target: VnidropFsPath) {
  const input = await openReadFileStream(source.uri);
  const output = await openWriteFileStream(target, { create: true, append: false });
  await input.pipeTo(output);
}

function sqliteTransient(entry: DirectoryEntry) {
  return entry.type === 'File' && (entry.name === 'core.sqlite-wal' || entry.name === 'core.sqlite-shm');
}

async function mirrorDirectory(source: VnidropFsPath, target: VnidropFsPath, relativePath = '', databaseSnapshot?: VnidropFsPath) {
  let targetDirectory = target;
  if (!(await pathExists(targetDirectory))) {
    if (typeof target !== 'string') throw new Error('外部目录不存在。');
    const name = target.replace(/[\\/]+$/, '').split(/[\\/]/).pop();
    const parent = target.replace(/[\\/]+$/, '').replace(/[\\/][^\\/]+$/, '');
    if (!name || !parent || parent === target) throw new Error('私有导入目录的父目录无效。');
    targetDirectory = await makeDirectory(parent, name);
  }
  const sourceEntries = await entries(source);
  const remaining = new Map((await entries(targetDirectory)).map((entry) => [entry.name, entry]));
  for (const entry of sourceEntries) {
    if (!entry.name || entry.name === '.' || entry.name === '..' || /[\\/]/.test(entry.name)) throw new Error('目录条目名称无效。');
    if (sqliteTransient(entry)) continue;
    const current = remaining.get(entry.name);
    remaining.delete(entry.name);
    const entryPath = `${relativePath}${entry.name}`;
    if (entry.type === 'Dir') {
      if (current && current.type !== 'Dir') throw new Error(`目录与同名文件冲突：${entry.name}`);
      const child = current?.uri ?? await makeDirectory(target, entry.name);
      await mirrorDirectory(entry.uri, child, `${entryPath}/`, databaseSnapshot);
      continue;
    }
    if (current && current.type !== 'File') throw new Error(`文件与同名目录冲突：${entry.name}`);
    const fromSnapshot = entryPath === '.moninote/core.sqlite' && databaseSnapshot !== undefined;
    if (!fromSnapshot && current && unchanged(entry, current)) continue;
    const child = current?.uri ?? await makeFile(target, entry.name, entry.mimeType ?? 'application/octet-stream');
    await copyFile(fromSnapshot ? { ...entry, uri: databaseSnapshot! } : entry, child);
  }
  for (const entry of remaining.values()) await removeEntry(entry);
}

const queues = new Map<string, Promise<void>>();
const timers = new Map<string, number>();

function enqueue(vaultId: string, action: () => Promise<void>) {
  const next = (queues.get(vaultId) ?? Promise.resolve()).then(action);
  queues.set(vaultId, next);
  return next.finally(() => {
    if (queues.get(vaultId) === next) queues.delete(vaultId);
  });
}

export async function importMobileExternal(location: Exclude<PickedDirectory, string>) {
  if (!isMobilePlatform()) throw new Error('当前平台没有移动端外部目录。');
  const target = await vaultApi.mobileImportTarget();
  await mirrorDirectory(location, target);
  return target;
}

export function importMobileExternalInto(vaultId: string) {
  const link = mobileExternalLink(vaultId);
  if (!link) return Promise.resolve();
  if (link.exportLocalFirst) {
    return flushMobileExternal(vaultId).then(() => {
      linkMobileExternal(vaultId, link.localPath, link.location);
    });
  }
  return enqueue(vaultId, async () => {
    await vaultApi.mobilePrepareImport(vaultId);
    try {
      await mirrorDirectory(link.location, link.localPath);
    } finally {
      await vaultApi.mobileCompleteImport(vaultId);
    }
  });
}

export function flushMobileExternal(vaultId: string) {
  const link = mobileExternalLink(vaultId);
  const timer = timers.get(vaultId);
  if (timer !== undefined) {
    window.clearTimeout(timer);
    timers.delete(vaultId);
  }
  if (!link) return Promise.resolve();
  return enqueue(vaultId, async () => {
    const snapshot = await vaultApi.mobileExportSnapshot(vaultId);
    try {
      await mirrorDirectory(link.localPath, link.location, '', snapshot);
    } finally {
      await removeLocalEntry(snapshot);
    }
  });
}

export function scheduleMobileExternalFlush(vaultId: string) {
  if (!mobileExternalLink(vaultId)) return;
  const previous = timers.get(vaultId);
  if (previous !== undefined) window.clearTimeout(previous);
  const timer = window.setTimeout(() => {
    timers.delete(vaultId);
    void flushMobileExternal(vaultId).catch((error: unknown) => {
      showNotice(`外部仓库写入失败：${failureMessage(error)}`, 'error');
    });
  }, 300);
  timers.set(vaultId, timer);
}
