import type { DocumentAnalysis, WikiRenameResult } from './analysisTypes';

type Pending = {
  resolve: (value: DocumentAnalysis | WikiRenameResult[]) => void;
  reject: (error: Error) => void;
};

/** Markdown 分析 Worker 在第一次真实分析时创建；仓库切换时释放，分析缓存随仓库一起清空。 */
class MarkdownWorker {
  private worker: Worker | null = null;
  private requestId = 0;
  private pending = new Map<number, Pending>();
  private cache = new Map<string, DocumentAnalysis>();

  private ensure(): Worker {
    if (this.worker) return this.worker;
    const worker = new Worker(new URL('../workers/markdownAnalysis.worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (event) => {
      const response = event.data;
      const pending = this.pending.get(response.id);
      if (!pending) return;
      this.pending.delete(response.id);
      pending.resolve(response.type === 'analyze' ? response.analysis : response.results);
    };
    worker.onerror = (event) => {
      const error = new Error(event.message || 'Markdown 分析 Worker 运行失败。');
      this.fail(error);
    };
    this.worker = worker;
    return worker;
  }

  private fail(error: Error) {
    this.pending.forEach((pending) => pending.reject(error));
    this.pending.clear();
    this.worker?.terminate();
    this.worker = null;
  }

  private request<T>(type: 'analyze' | 'rename', payload: Record<string, unknown>): Promise<T> {
    const id = ++this.requestId;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: DocumentAnalysis | WikiRenameResult[]) => void, reject });
      this.ensure().postMessage({ id, type, ...payload });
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

  release() {
    this.fail(new Error('Markdown 分析已经随仓库切换结束。'));
    this.cache.clear();
  }
}

export const markdownWorker = new MarkdownWorker();
