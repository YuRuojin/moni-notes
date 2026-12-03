import type { DocumentAnalysis, WikiRenameResult } from './analysisTypes';

type Pending = {
  resolve: (value: DocumentAnalysis | WikiRenameResult[]) => void;
  reject: (error: Error) => void;
};

class MarkdownWorker {
  private worker = new Worker(new URL('../workers/markdownAnalysis.worker.ts', import.meta.url), { type: 'module' });
  private requestId = 0;
  private pending = new Map<number, Pending>();
  private cache = new Map<string, DocumentAnalysis>();

  constructor() {
    this.worker.onmessage = (event) => {
      const response = event.data;
      const pending = this.pending.get(response.id);
      if (!pending) return;
      this.pending.delete(response.id);
      pending.resolve(response.type === 'analyze' ? response.analysis : response.results);
    };
    this.worker.onerror = (event) => {
      const error = new Error(event.message || 'Markdown 分析 Worker 运行失败。');
      this.pending.forEach((pending) => pending.reject(error));
      this.pending.clear();
    };
  }

  private request<T>(type: 'analyze' | 'rename', payload: Record<string, unknown>): Promise<T> {
    const id = ++this.requestId;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: DocumentAnalysis | WikiRenameResult[]) => void, reject });
      this.worker.postMessage({ id, type, ...payload });
    });
  }

  analyze(source: string) {
    return this.request<DocumentAnalysis>('analyze', { source });
  }

  analyzeDocument(noteId: string, source: string, revision: number) {
    const key = `${noteId}:${revision}`;
    const cached = this.cache.get(key);
    if (cached) return Promise.resolve(cached);
    return this.analyze(source).then((analysis) => {
      this.cache.set(key, analysis);
      if (this.cache.size > 200) this.cache.delete(this.cache.keys().next().value ?? '');
      return analysis;
    });
  }

  renameWikiLinks(documents: { noteId: string; source: string }[], oldName: string, newName: string) {
    return this.request<WikiRenameResult[]>('rename', { documents, oldName, newName });
  }
}

export const markdownWorker = new MarkdownWorker();
