import type { DocumentAnalysis } from './analysisTypes';

type Pending = {
  resolve: (value: DocumentAnalysis) => void;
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
      const pending = this.pending.get(event.data.id);
      if (!pending) return;
      this.pending.delete(event.data.id);
      pending.resolve(event.data.analysis);
    };
    worker.onerror = (event) => {
      this.fail(new Error(event.message || 'Markdown 分析 Worker 运行失败。'));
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

  private analyze(source: string): Promise<DocumentAnalysis> {
    const id = ++this.requestId;
    return new Promise<DocumentAnalysis>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ensure().postMessage({ id, type: 'analyze', source });
    });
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

  release() {
    this.fail(new Error('Markdown 分析已经随仓库切换结束。'));
    this.cache.clear();
  }
}

export const markdownWorker = new MarkdownWorker();
