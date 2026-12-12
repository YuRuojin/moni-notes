import { fileIo as fs, hash } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import { BusinessError } from '@kit.BasicServicesKit';

const NOTE_SUFFIX: string = '.md';
export const TEMPORARY_SUFFIX: string = '.tmp';
const HASH_CHUNK_BYTES: number = 1024 * 1024;
export const MISSING_FILE: number = 13900002;

// 并发操作期间被其他操作删除的文件属于正常情况
export function moniIsMissing(error: Error): boolean {
  return (error as BusinessError).code === MISSING_FILE;
}

// ISO 8601 时间戳，用于同步基线、删除标记与状态
export function moniTimestamp(): string {
  return new Date().toISOString();
}

// 应用内部文件不参与笔记列表、搜索与同步：点号开头的状态目录，以及尚未写完的临时文件
export function moniIsInternalName(name: string): boolean {
  return name.startsWith('.') || name.endsWith(TEMPORARY_SUFFIX);
}

export function moniIsNote(relativePath: string): boolean {
  return relativePath.endsWith(NOTE_SUFFIX);
}

export function moniEntryName(relativePath: string): string {
  const separator: number = relativePath.lastIndexOf('/');
  return separator < 0 ? relativePath : relativePath.substring(separator + 1);
}

export function moniParentPath(relativePath: string): string {
  const separator: number = relativePath.lastIndexOf('/');
  return separator < 0 ? '' : relativePath.substring(0, separator);
}

export function moniNoteTitle(relativePath: string): string {
  const name: string = moniEntryName(relativePath);
  return name.substring(0, name.length - NOTE_SUFFIX.length);
}

// 仓库内的相对路径由普通分段组成，不允许指向仓库之外
export function moniValidatePath(relativePath: string): void {
  const segments: string[] = relativePath.split('/');
  const invalid: boolean = relativePath.length === 0 || relativePath.startsWith('/') || relativePath.includes('\\') ||
    segments.some((segment: string): boolean => segment.length === 0 || segment === '.' || segment === '..');
  if (invalid) {
    throw new Error(`仓库路径无效：${relativePath}`);
  }
}

// 笔记、目录与附件操作只接受可见文件，内部文件由各自的状态入口访问
export function moniValidateVisiblePath(relativePath: string): void {
  moniValidatePath(relativePath);
  if (relativePath.split('/').some((segment: string): boolean => moniIsInternalName(segment))) {
    throw new Error(`仓库路径指向内部文件：${relativePath}`);
  }
}

export function moniTemporaryName(name: string): string {
  return `.${name}.${util.generateRandomUUID(true)}${TEMPORARY_SUFFIX}`;
}

export function moniTextBytes(text: string): Uint8Array {
  if (text.length === 0) {
    return new Uint8Array(0);
  }
  return new util.TextEncoder().encodeInto(text);
}

export function moniBytesText(bytes: Uint8Array): string {
  return util.TextDecoder.create('utf-8').decodeToString(bytes);
}

export function moniBytesHash(bytes: Uint8Array): string {
  const stream: hash.HashStream = hash.createHash('sha256');
  stream.update(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  return stream.digest().toLowerCase();
}

export async function moniFileHash(absolutePath: string): Promise<string> {
  return (await hash.hash(absolutePath, 'sha256')).toLowerCase();
}

// 不插入异步操作的摘要计算，用于检查与替换必须连续完成的落盘步骤
export function moniFileSyncHash(absolutePath: string): string {
  const total: number = fs.statSync(absolutePath).size;
  const file: fs.File = fs.openSync(absolutePath, fs.OpenMode.READ_ONLY);
  const stream: hash.HashStream = hash.createHash('sha256');
  const buffer: ArrayBuffer = new ArrayBuffer(HASH_CHUNK_BYTES);
  let offset: number = 0;
  try {
    while (offset < total) {
      const length: number = fs.readSync(file.fd, buffer, { offset: offset });
      if (length <= 0) {
        break;
      }
      stream.update(length === HASH_CHUNK_BYTES ? buffer : buffer.slice(0, length));
      offset += length;
    }
  } finally {
    fs.closeSync(file);
  }
  return stream.digest().toLowerCase();
}
