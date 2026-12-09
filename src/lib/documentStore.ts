import * as Y from 'yjs';
import { IndexeddbPersistence } from 'y-indexeddb';
import type { NoteNode, SaveStatus } from '../types';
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
  pendingUpdates: Uint8Array[];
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

function cancelled(): Promise<never> {
  return new Promise<never>(() => undefined);
}

function asUpdates(value: unknown): Uint8Array[] {
  if (typeof value === 'string') {
    const parsed: unknown = JSON.parse(value);
    return asUpdates(parsed);
  }
  if (!Array.isArray(value)) return [];
  return value.map((update) => {
    if (!Array.isArray(update) || update.some((byte) => !Number.isInteger(byte) || byte < 0 || byte > 255)) {
      throw new Error('本地文档增量队列损坏。');
    }
    return new Uint8Array(update);
  });
}

function hasContent(update: Uint8Array) {
  return update.some((byte) => byte !== 0);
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
    if (sessions.get(note.id) === tracked) sessions.delete(note.id);
    if (heldVaults.has(note.vaultId)) return cancelled();
    throw error;
  });
  sessions.set(note.id, tracked);
  return tracked;
}

export function holdVaultDocuments(vaultId: string) {
  if (!heldVaults.has(vaultId)) heldVaults.set(vaultId, { released: false, waiters: [] });
}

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
  const localUpdate = Y.encodeStateAsUpdate(doc, new Uint8Array(snapshot.stateVector));
  const storedPending = await persistence.get('pending') === '1';
  const storedUpdates = asUpdates(await persistence.get('pendingUpdates'));
  const pendingUpdates = storedUpdates.length > 0
    ? storedUpdates
    : storedPending || hasContent(localUpdate)
      ? [localUpdate]
      : [];
  Y.applyUpdate(doc, new Uint8Array(snapshot.state), EXTERNAL_ORIGIN);
  const text = doc.getText('content');
  const session: DocumentSession = {
    note: snapshot.note as NoteNode,
    noteId: note.id,
    vaultId: note.vaultId,
    doc,
    text,
    persistence,
    undoManager: new Y.UndoManager(text),
    revision: Number(await persistence.get('revision') ?? 0),
    baseRevision: snapshot.revision,
    pending: pendingUpdates.length > 0,
    pendingUpdates,
    status: 'saved',
    updatedAt: snapshot.updatedAt,
    lastError: null,
  };
  observeSession(session);
  if (session.pending) {
    setStatus(session, 'saving');
    scheduleSave(session);
  }
  return session;
}

function observeSession(session: DocumentSession) {
  session.doc.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin === session.persistence || origin === EXTERNAL_ORIGIN) return;
    session.pendingUpdates.push(update);
    session.revision += 1;
    session.updatedAt = new Date().toISOString();
    session.pending = true;
    session.lastError = null;
    updateListeners.get(session.noteId)?.forEach((listener) => listener(session.revision));
    setStatus(session, 'saving');
    void session.persistence.set('pending', '1');
    void session.persistence.set('pendingUpdates', JSON.stringify(session.pendingUpdates.map((update) => Array.from(update))));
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

async function persistQueue(session: DocumentSession, updates: Uint8Array[]) {
  session.pendingUpdates = updates;
  session.pending = updates.length > 0;
  await session.persistence.set('pendingUpdates', JSON.stringify(updates.map((update) => Array.from(update))));
  await session.persistence.set('pending', session.pending ? '1' : '0');
}

async function persistSession(session: DocumentSession) {
  if (saving.has(session.noteId) || session.pendingUpdates.length === 0) return;
  saving.add(session.noteId);
  const persistedRevision = session.revision;
  const updates = [...session.pendingUpdates];
  const operationId = crypto.randomUUID();
  savingOperations.add(operationId);
  try {
    const snapshot = await vaultApi.applyDocument(
      session.vaultId,
      session.noteId,
      updates.map((update) => Array.from(update)),
      session.baseRevision,
      operationId,
    );
    Y.applyUpdate(session.doc, new Uint8Array(snapshot.state), EXTERNAL_ORIGIN);
    session.note = snapshot.note as NoteNode;
    session.baseRevision = snapshot.revision;
    session.updatedAt = snapshot.updatedAt;
    await persistQueue(session, session.pendingUpdates.slice(updates.length));
    await session.persistence.set('baseRevision', snapshot.revision);
    await session.persistence.set('revision', persistedRevision);
    await session.persistence.set('updatedAt', snapshot.updatedAt);
    if (session.pending) scheduleSave(session);
    else setStatus(session, 'saved');
  } catch (error) {
    session.pending = true;
    session.lastError = error instanceof Error ? error.message : String(error);
    setStatus(session, 'error');
    await session.persistence.set('pending', '1');
  } finally {
    savingOperations.delete(operationId);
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
  if (session.pendingUpdates.length > 0) await persistSession(session);
  if (session.status === 'error') throw new Error(`「${session.note.name}」保存失败：${session.lastError ?? '文档保存失败。'}`);
}

export async function flushVaultDocuments(vaultId: string) {
  const open = await Promise.all([...sessions.values()]);
  for (const session of open.filter((item) => item.vaultId === vaultId)) {
    await flushDocument(session.noteId);
  }
}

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
  const snapshot = await vaultApi.readDocument(note.vaultId, note.id);
  Y.applyUpdate(session.doc, new Uint8Array(snapshot.state), EXTERNAL_ORIGIN);
  session.note = snapshot.note as NoteNode;
  session.baseRevision = snapshot.revision;
  session.updatedAt = snapshot.updatedAt;
  session.lastError = null;
  session.revision += 1;
  await session.persistence.set('baseRevision', snapshot.revision);
  if (session.pendingUpdates.length > 0) scheduleSave(session);
  else setStatus(session, 'saved');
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
