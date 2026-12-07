import { useEffect, useRef, useState } from 'react';
import { NoData } from 'animal-island-ui';
import { FileText, Search } from 'lucide-react';
import type { SearchResult } from '../types';

interface SearchResultsProps {
  vaultId: string;
  query: string;
  results: SearchResult[];
  /** 匹配的笔记总数；结果数量有上限时大于 `results.length` */
  total: number;
  searching: boolean;
  onSelect: (noteId: string) => void;
}

const ROW_HEIGHT = 88;

export function SearchResults({ vaultId, query, results, total, searching, onSelect }: SearchResultsProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<number | null>(null);
  const [viewport, setViewport] = useState({ top: 0, height: 600 });

  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      setViewport((current) => ({ ...current, height: entry.contentRect.height }));
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  if (!searching && results.length === 0) {
    return (
      <div className="search-results">
        <div className="search-results-summary">找到 0 篇笔记</div>
        <NoData variant="search" size="small" icon={<Search size={40} />} title="没有找到相关笔记" description={`试试其他名称、路径或正文中的关键词。当前关键词：${query}`} />
      </div>
    );
  }

  const start = Math.max(0, Math.floor(viewport.top / ROW_HEIGHT) - 4);
  const end = Math.min(results.length, Math.ceil((viewport.top + viewport.height) / ROW_HEIGHT) + 4);

  return (
    <div
      className="search-results"
      ref={containerRef}
      onScroll={(event) => {
        if (frameRef.current !== null) return;
        const top = event.currentTarget.scrollTop;
        frameRef.current = requestAnimationFrame(() => {
          setViewport((current) => ({ ...current, top }));
          frameRef.current = null;
        });
      }}
    >
      <div className="search-results-summary">{searching ? '正在搜索……' : total > results.length ? `找到 ${total} 篇笔记，显示前 ${results.length} 篇` : `找到 ${results.length} 篇笔记`}</div>
      <div style={{ height: results.length * ROW_HEIGHT, position: 'relative' }}>
        {results.slice(start, end).map((result, index) => (
          <div
            className="search-result"
            key={result.note.id}
            role="button"
            tabIndex={0}
            data-menu-context="search-result"
            data-shortcut-scope="tree"
            data-vault-id={vaultId}
            data-node-id={result.note.id}
            data-note-id={result.note.id}
            style={{ transform: `translateY(${(start + index) * ROW_HEIGHT}px)` }}
            onClick={() => onSelect(result.note.id)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                onSelect(result.note.id);
              }
            }}
          >
            <div className="search-result-title"><FileText size={16} />{result.note.name}</div>
            <div className="search-result-path">{result.path}</div>
            <div className="search-result-snippet">{result.snippet}</div>
          </div>
        ))}
      </div>
    </div>
  );
}
