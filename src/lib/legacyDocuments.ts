import * as Y from 'yjs';
import { IndexeddbPersistence } from 'y-indexeddb';

/** 原型正文保存在浏览器文档会话存储中，迁移时读取一次。 */
export async function readLegacyDocument(noteId: string) {
  const doc = new Y.Doc({ gc: true });
  const persistence = new IndexeddbPersistence(`moni-notes.document.${noteId}`, doc);
  await persistence.whenSynced;
  const content = doc.getText('content').toString();
  await persistence.destroy();
  doc.destroy();
  return content;
}

export function deleteLegacyDocument(noteId: string) {
  return new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(`moni-notes.document.${noteId}`);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error ?? new Error('无法删除原型文档存储。'));
    request.onblocked = () => reject(new Error('原型文档存储正在被使用，关闭其他窗口后重试。'));
  });
}
