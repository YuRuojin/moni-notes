import * as Y from 'yjs';
import { IndexeddbPersistence } from 'y-indexeddb';
import type { NoteNode, SaveStatus } from '../types';

export interface DocumentSession {
  noteId: string;
  doc: Y.Doc;
  text: Y.Text;
  persistence: IndexeddbPersistence;
  undoManager: Y.UndoManager;
  revision: number;
  status: SaveStatus;
  updatedAt: string | null;
}

interface SessionSnapshot {
  revision: number;
  status: SaveStatus;
  updatedAt: string | null;
}

type Listener = (snapshot: SessionSnapshot) => void;

const sessions = new Map<string, Promise<DocumentSession>>();
const listeners = new Map<string, Set<Listener>>();
const updateListeners = new Map<string, Set<(revision: number) => void>>();
const saveTimers = new Map<string, ReturnType<typeof setTimeout>>();

export function openDocument(note: NoteNode): Promise<DocumentSession> {
  const existing = sessions.get(note.id);
  if (existing) return existing;
  const opening = createSession(note);
  sessions.set(note.id, opening);
  return opening;
}

async function createSession(note: NoteNode): Promise<DocumentSession> {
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
  const session: DocumentSession = {
    noteId: note.id,
    doc,
    text,
    persistence,
    undoManager: new Y.UndoManager(text),
    revision,
    status: 'saved',
    updatedAt: typeof updatedAtValue === 'string' ? updatedAtValue : null,
  };
  doc.on('update', (_update: Uint8Array, origin: unknown) => {
    if (origin === persistence) return;
    session.revision += 1;
    session.updatedAt = new Date().toISOString();
    updateListeners.get(note.id)?.forEach((listener) => listener(session.revision));
    setStatus(session, 'saving');
    const activeTimer = saveTimers.get(note.id);
    if (activeTimer) clearTimeout(activeTimer);
    saveTimers.set(note.id, setTimeout(() => {
      void persistSession(session);
    }, 450));
  });
  return session;
}

async function persistSession(session: DocumentSession) {
  const persistedRevision = session.revision;
  await session.persistence.set('revision', persistedRevision);
  await session.persistence.set('updatedAt', session.updatedAt ?? new Date().toISOString());
  if (session.revision === persistedRevision) setStatus(session, 'saved');
}

function setStatus(session: DocumentSession, status: SaveStatus) {
  if (session.status === status) return;
  session.status = status;
  const snapshot = getSessionSnapshot(session);
  listeners.get(session.noteId)?.forEach((listener) => listener(snapshot));
}

export function getSessionSnapshot(session: DocumentSession): SessionSnapshot {
  return { revision: session.revision, status: session.status, updatedAt: session.updatedAt };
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
