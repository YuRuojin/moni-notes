import * as Y from 'yjs';
import { IndexeddbPersistence } from 'y-indexeddb';
import type { DocumentSnapshot, NoteNode, SaveStatus } from '../types';
import { vaultApi } from './vaultApi';

export interface DocumentSession {
  note: NoteNode;
  noteId: string;
  vaultId: string;
  doc: Y.Doc;
  text: Y.Text;
  persistence: IndexeddbPersistence;
  undoManager: Y.UndoManager;
  revision: number;
  baseRevision: number;
  pending: boolean;
  status: SaveStatus;
  updatedAt: string | null;
  lastError: string | null;
}

interface SessionSnapshot {
  revision: number;
  status: SaveStatus;
  updatedAt: string | null;
  error: string | null;
}

type Listener = (snapshot: SessionSnapshot) => void;

/**
 * 正在释放的仓库。`released` 为 false 时新的读取等待释放的结果：释放被中止就继续执行；
 * `released` 为 true 表示仓库已经释放，属于它的文档操作一律视为取消。
 */
interface VaultHold {
  released: boolean;
  waiters: Array<() => void>;
}

const sessions = new Map<string, Promise<DocumentSession>>();
const listeners = new Map<string, Set<Listener>>();
const updateListeners = new Map<string, Set<(revision: number) => void>>();
const saveTimers = new Map<string, ReturnType<typeof setTimeout>>();
const saving = new Set<string>();
const savingOperations = new Set<string>();
const heldVaults = new Map<string, VaultHold>();
const EXTERNAL_ORIGIN = Symbol('moni-native-external');

/** 一个永远不会完成的 Promise，表示这项文档操作因为仓库被释放而取消。 */
function cancelled(): Promise<never> {
  return new Promise<never>(() => undefined);
}

export function openDocument(note: NoteNode): Promise<DocumentSession> {
  const existing = sessions.get(note.id);
  if (existing) return existing;
  const hold = heldVaults.get(note.vaultId);
  if (hold) {
    if (hold.released) return cancelled();
    return new Promise<DocumentSession>((resolve) => {
      hold.waiters.push(() => resolve(openDocument(note)));
    });
  }
  const tracked: Promise<DocumentSession> = createSession(note).catch((error: unknown) => {
    // 读取失败时不保留失败的 Promise，下一次打开重新读取
    if (sessions.get(note.id) === tracked) sessions.delete(note.id);
    // 读取期间仓库开始释放：这个仓库的界面已经交还给切换流程，读取按取消处理
    if (heldVaults.has(note.vaultId)) return cancelled();
    throw error;
  });
  sessions.set(note.id, tracked);
  return tracked;
}

/** 开始释放一个仓库：从这一刻起不再为它创建新的文档会话。 */
export function holdVaultDocuments(vaultId: string) {
  if (!heldVaults.has(vaultId)) heldVaults.set(vaultId, { released: false, waiters: [] });
}

/** 释放被中止，或者仓库重新在当前窗口显示：恢复它的文档会话，等待中的读取继续执行。 */
export function resumeVaultDocuments(vaultId: string) {
  const hold = heldVaults.get(vaultId);
  heldVaults.delete(vaultId);
  for (const resume of hold?.waiters ?? []) resume();
}

async function createSession(note: NoteNode): Promise<DocumentSession> {
  const snapshot = await vaultApi.readDocument(note.vaultId, note.id);
  const doc = new Y.Doc({ gc: true });
  const persistence = new IndexeddbPersistence(`moni-notes.document.${note.id}`, doc);
  await persistence.whenSynced;
  const text = doc.getText('content');
  const pending = await persistence.get('pending') === '1';
  const storedBase = Number(await persistence.get('baseRevision') ?? snapshot.revision);
  const session: DocumentSession = {
    note: snapshot.note as NoteNode,
    noteId: note.id,
    vaultId: note.vaultId,
    doc,
    text,
    persistence,
    undoManager: new Y.UndoManager(text),
    revision: Number(await persistence.get('revision') ?? 0),
    baseRevision: pending ? storedBase : snapshot.revision,
    pending,
    status: 'saved',
    updatedAt: snapshot.updatedAt,
    lastError: null,
  };
  if (!pending) {
    replaceText(session, snapshot.content);
    await persistence.set('baseRevision', snapshot.revision);
  } else if (text.length === 0 && snapshot.content.length > 0) {
    replaceText(session, snapshot.content);
  }
  observeSession(session);
  if (pending) scheduleSave(session);
  return session;
}

function replaceText(session: DocumentSession, content: string) {
  if (session.text.toString() === content) return;
  session.doc.transact(() => {
    session.text.delete(0, session.text.length);
    session.text.insert(0, content);
  }, EXTERNAL_ORIGIN);
}

function observeSession(session: DocumentSession) {
  session.doc.on('update', (_update: Uint8Array, origin: unknown) => {
    if (origin === session.persistence || origin === EXTERNAL_ORIGIN) return;
    session.revision += 1;
    session.updatedAt = new Date().toISOString();
    session.pending = true;
    session.lastError = null;
    updateListeners.get(session.noteId)?.forEach((listener) => listener(session.revision));
    setStatus(session, 'saving');
    void session.persistence.set('pending', '1');
    void session.persistence.set('revision', session.revision);
    void session.persistence.set('baseRevision', session.baseRevision);
    scheduleSave(session);
  });
}

function scheduleSave(session: DocumentSession) {
  const activeTimer = saveTimers.get(session.noteId);
  if (activeTimer) clearTimeout(activeTimer);
  saveTimers.set(session.noteId, setTimeout(() => {
    void persistSession(session);
  }, 450));
}

async function persistSession(session: DocumentSession) {
  if (saving.has(session.noteId)) return;
  saving.add(session.noteId);
  const persistedRevision = session.revision;
  const content = session.text.toString();
  try {
    const operationId = crypto.randomUUID();
    savingOperations.add(operationId);
    let snapshot: DocumentSnapshot;
    try {
      snapshot = await vaultApi.saveDocument(session.vaultId, session.noteId, content, session.baseRevision, operationId);
    } finally {
      savingOperations.delete(operationId);
    }
    session.note = snapshot.note;
    session.baseRevision = snapshot.revision;
    session.updatedAt = snapshot.updatedAt;
    await session.persistence.set('baseRevision', snapshot.revision);
    await session.persistence.set('revision', persistedRevision);
    await session.persistence.set('updatedAt', snapshot.updatedAt);
    if (session.revision === persistedRevision) {
      session.pending = false;
      await session.persistence.set('pending', '0');
      setStatus(session, 'saved');
    } else {
      scheduleSave(session);
    }
  } catch (error) {
    session.pending = true;
    session.lastError = error instanceof Error ? error.message : String(error);
    setStatus(session, 'error');
    await session.persistence.set('pending', '1');
  } finally {
    saving.delete(session.noteId);
  }
}

export async function flushDocument(noteId: string) {
  const timer = saveTimers.get(noteId);
  if (timer) clearTimeout(timer);
  saveTimers.delete(noteId);
  const opening = sessions.get(noteId);
  if (!opening) return;
  const session = await opening;
  if (saving.has(noteId)) {
    await new Promise<void>((resolve) => {
      const interval = setInterval(() => {
        if (!saving.has(noteId)) {
          clearInterval(interval);
          resolve();
        }
      }, 20);
    });
  }
  if (session.pending) await persistSession(session);
  if (session.status === 'error') throw new Error(`「${session.note.name}」保存失败：${session.lastError ?? '文档保存失败。'}`);
}

export async function flushVaultDocuments(vaultId: string) {
  const open = await Promise.all([...sessions.values()]);
  for (const session of open.filter((item) => item.vaultId === vaultId)) {
    await flushDocument(session.noteId);
  }
}

/** 释放一个仓库的全部文档会话。调用方先调用 `holdVaultDocuments` 并完成保存；仍有未保存内容时拒绝释放。 */
export async function releaseVaultDocuments(vaultId: string) {
  const open = await Promise.all([...sessions.values()]);
  for (const session of open.filter((item) => item.vaultId === vaultId)) {
    if (session.pending || session.status === 'error') throw new Error(`「${session.note.name}」仍有未保存的修改。`);
    const timer = saveTimers.get(session.noteId);
    if (timer) clearTimeout(timer);
    saveTimers.delete(session.noteId);
    listeners.delete(session.noteId);
    updateListeners.delete(session.noteId);
    sessions.delete(session.noteId);
    session.undoManager.destroy();
    await session.persistence.destroy();
    session.doc.destroy();
  }
  const hold = heldVaults.get(vaultId);
  if (!hold) throw new Error('释放仓库之前必须先停止它的文档会话。');
  hold.released = true;
}

export async function refreshDocumentFromNative(note: NoteNode, operationId?: string) {
  if (operationId && savingOperations.has(operationId)) return;
  const opening = sessions.get(note.id);
  if (!opening) return;
  const session = await opening;
  if (note.revision === session.note.revision) {
    session.note = note;
    return;
  }
  if (session.pending) {
    session.lastError = '磁盘文件在外部发生变化，当前文档仍有未保存修改。请导出当前正文后再处理冲突。';
    setStatus(session, 'error');
    return;
  }
  const snapshot = await vaultApi.readDocument(note.vaultId, note.id);
  replaceText(session, snapshot.content);
  session.note = snapshot.note as NoteNode;
  session.baseRevision = snapshot.revision;
  session.updatedAt = snapshot.updatedAt;
  session.lastError = null;
  await session.persistence.set('baseRevision', snapshot.revision);
  setStatus(session, 'saved');
  updateListeners.get(note.id)?.forEach((listener) => listener(session.revision));
}

function setStatus(session: DocumentSession, status: SaveStatus) {
  session.status = status;
  const snapshot = getSessionSnapshot(session);
  listeners.get(session.noteId)?.forEach((listener) => listener(snapshot));
}

export function getSessionSnapshot(session: DocumentSession): SessionSnapshot {
  return { revision: session.revision, status: session.status, updatedAt: session.updatedAt, error: session.lastError };
}

export function subscribeToSession(noteId: string, listener: Listener) {
  const group = listeners.get(noteId) ?? new Set<Listener>();
  group.add(listener);
  listeners.set(noteId, group);
  return () => {
    group.delete(listener);
    if (group.size === 0) listeners.delete(noteId);
  };
}

export function subscribeToDocumentUpdates(noteId: string, listener: (revision: number) => void) {
  const group = updateListeners.get(noteId) ?? new Set<(revision: number) => void>();
  group.add(listener);
  updateListeners.set(noteId, group);
  return () => {
    group.delete(listener);
    if (group.size === 0) updateListeners.delete(noteId);
  };
}

export async function readDocument(note: NoteNode) {
  const session = await openDocument(note);
  return session.text.toString();
}
