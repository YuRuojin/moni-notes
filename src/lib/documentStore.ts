import * as Y from 'yjs';
import { IndexeddbPersistence } from 'y-indexeddb';
import type { DocumentSnapshot, NoteNode, SaveStatus } from '../types';
import { isNativeClient, vaultApi } from './vaultApi';

export interface DocumentSession {
  note: NoteNode;
  noteId: string;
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

const sessions = new Map<string, Promise<DocumentSession>>();
const listeners = new Map<string, Set<Listener>>();
const updateListeners = new Map<string, Set<(revision: number) => void>>();
const saveTimers = new Map<string, ReturnType<typeof setTimeout>>();
const saving = new Set<string>();
const savingOperations = new Set<string>();
const EXTERNAL_ORIGIN = Symbol('moni-native-external');

export function openDocument(note: NoteNode): Promise<DocumentSession> {
  const existing = sessions.get(note.id);
  if (existing) return existing;
  const opening = isNativeClient ? createNativeSession(note) : createBrowserSession(note);
  sessions.set(note.id, opening);
  return opening;
}

function baseSession(note: NoteNode, doc: Y.Doc, text: Y.Text, persistence: IndexeddbPersistence): DocumentSession {
  return {
    note,
    noteId: note.id,
    doc,
    text,
    persistence,
    undoManager: new Y.UndoManager(text),
    revision: 0,
    baseRevision: note.revision,
    pending: false,
    status: 'saved',
    updatedAt: note.updatedAt,
    lastError: null,
  };
}

async function createBrowserSession(note: NoteNode): Promise<DocumentSession> {
  const doc = new Y.Doc({ gc: true });
  const persistence = new IndexeddbPersistence(`moni-notes.document.${note.id}`, doc);
  await persistence.whenSynced;
  const text = doc.getText('content');
  const seedVersion = await persistence.get('seedVersion');
  if (note.initialContent !== undefined && seedVersion !== 1) {
    if (text.length === 0) text.insert(0, note.initialContent);
    await persistence.set('seedVersion', 1);
  }
  const revision = Number(await persistence.get('revision') ?? 0);
  const updatedAtValue = await persistence.get('updatedAt');
  const session = baseSession(note, doc, text, persistence);
  session.revision = revision;
  session.updatedAt = typeof updatedAtValue === 'string' ? updatedAtValue : null;
  observeSession(session);
  return session;
}

async function createNativeSession(note: NoteNode): Promise<DocumentSession> {
  const snapshot = await vaultApi.readDocument(note.vaultId, note.id);
  const doc = new Y.Doc({ gc: true });
  const persistence = new IndexeddbPersistence(`moni-notes.document.${note.id}`, doc);
  await persistence.whenSynced;
  const text = doc.getText('content');
  const pending = await persistence.get('pending') === '1';
  const storedBase = Number(await persistence.get('baseRevision') ?? snapshot.revision);
  const session = baseSession(snapshot.note, doc, text, persistence);
  session.baseRevision = pending ? storedBase : snapshot.revision;
  session.pending = pending;
  session.revision = Number(await persistence.get('revision') ?? 0);
  if (!pending) {
    replaceText(session, snapshot.content);
    session.updatedAt = snapshot.updatedAt;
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
    if (isNativeClient) {
      void session.persistence.set('pending', '1');
      void session.persistence.set('revision', session.revision);
      void session.persistence.set('baseRevision', session.baseRevision);
    }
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
    if (isNativeClient) {
      const operationId = crypto.randomUUID();
      savingOperations.add(operationId);
      let snapshot: DocumentSnapshot;
      try {
        snapshot = await vaultApi.saveDocument(session.note.vaultId, session.noteId, content, session.baseRevision, operationId);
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
    } else {
      await session.persistence.set('revision', persistedRevision);
      await session.persistence.set('updatedAt', session.updatedAt ?? new Date().toISOString());
      if (session.revision === persistedRevision) {
        session.pending = false;
        setStatus(session, 'saved');
      }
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
  if (session.status === 'error') throw new Error(session.lastError ?? '文档保存失败。');
}

export async function flushVaultDocuments(vaultId: string) {
  const open = await Promise.all([...sessions.values()]);
  for (const session of open.filter((session) => session.note.vaultId === vaultId)) {
    await flushDocument(session.noteId);
  }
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
  session.note = snapshot.note;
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

export async function readLegacyDocument(note: NoteNode) {
  const doc = new Y.Doc({ gc: true });
  const persistence = new IndexeddbPersistence(`moni-notes.document.${note.id}`, doc);
  await persistence.whenSynced;
  const content = doc.getText('content').toString();
  const result = content || note.initialContent || '';
  await persistence.destroy();
  doc.destroy();
  return result;
}
