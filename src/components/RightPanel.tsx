import { useEffect, useId, useState, type ReactNode } from 'react';
import { Button, NoData, Scrollbar } from 'animal-island-ui';
import { AppTooltip as Tooltip } from './AppTooltip';
import { AnimatePresence, motion } from 'motion/react';
import { ExternalLink, FileText, Link2, List, PanelRight, Share2 } from 'lucide-react';
import { listNotes } from '../lib/workspace';
import { markdownWorker } from '../lib/markdownWorker';
import { openDocument, subscribeToDocumentUpdates } from '../lib/documentStore';
import { failureMessage, vaultApi } from '../lib/vaultApi';
import type { DocumentAnalysis, LinkInfo } from '../lib/analysisTypes';
import type { Backlink, InfoTab, NoteNode, Vault } from '../types';
import { useApp } from '../app/AppContext';
import { motionInitial } from '../app/motion';
import { PluginViews } from '../plugins/PluginView';
import './RightPanel.css';

interface RightPanelProps {
  note: NoteNode;
  vault: Vault;
  lowPowerMode: boolean;
  /** 当前显示的分类，保存在仓库的界面会话中。 */
  tab: InfoTab;
  onTabChange: (tab: InfoTab) => void;
  onReveal: (position: number) => void;
  onWikiLink: (target: string) => void;
  onOpenNote: (noteId: string) => void;
  onClose: () => void;
}

const emptyAnalysis: DocumentAnalysis = { headings: [], links: [] };

export function RightPanel({ note, vault, lowPowerMode, tab, onTabChange, onReveal, onWikiLink, onOpenNote, onClose }: RightPanelProps) {
  const { motionDisabled } = useApp();
  const [analysis, setAnalysis] = useState<DocumentAnalysis>(emptyAnalysis);
  const [backlinks, setBacklinks] = useState<Backlink[]>([]);
  // 正文或其他笔记读取失败时在面板中显示原因
  const [analysisError, setAnalysisError] = useState<string | null>(null);
  const tabPrefix = `note-info-${useId().replace(/:/g, '')}`;
  const notesByName = new Map(listNotes(vault.nodes).map((item) => [item.name, item.id]));

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setAnalysisError(null);
    const analyze = () => {
      void openDocument(note).then((session) => markdownWorker.analyzeDocument(note.id, session.text.toString(), session.revision)).then((result) => {
        if (active) setAnalysis(result);
      }).catch((error: unknown) => {
        if (active) setAnalysisError(failureMessage(error));
      });
    };
    analyze();
    const unsubscribe = subscribeToDocumentUpdates(note.id, () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(analyze, lowPowerMode ? 700 : 260);
    });
    return () => {
      active = false;
      if (timer) clearTimeout(timer);
      unsubscribe();
    };
  }, [note, lowPowerMode]);

  useEffect(() => {
    let active = true;
    setBacklinks([]);
    // 反向链接保存在仓库的派生索引中：查询不打开其他笔记，也不在界面线程解析正文
    void vaultApi.backlinks(vault.id, note.id).then((links) => {
      if (active) setBacklinks(links);
    }).catch((error: unknown) => {
      if (active) setAnalysisError(failureMessage(error));
    });
    return () => {
      active = false;
    };
  }, [note.id, note.name, vault.id, vault.treeRevision]);

  function openLink(link: LinkInfo) {
    if (link.kind === 'wiki') onWikiLink(link.target);
    else if (/^https?:\/\//.test(link.target)) window.open(link.target, '_blank', 'noopener,noreferrer');
  }

  const outline = (
    <Scrollbar height="100%" className="info-scroll" thumbColor="var(--animal-primary-color-active)">
      {analysis.headings.length ? (
        <div className="outline-list">
          {analysis.headings.map((heading) => (
            <Button
              key={heading.id}
              type="text"
              size="small"
              block
              data-menu-context="outline"
              data-position={heading.position}
              data-text={heading.text}
              data-note-id={note.id}
              data-vault-id={vault.id}
              onClick={() => onReveal(heading.position)}
            >
              <span style={{ paddingLeft: (heading.level - 1) * 12 }}>H{heading.level} · {heading.text || '未命名标题'}</span>
            </Button>
          ))}
        </div>
      ) : <NoData size="small" variant="simple" icon={<List size={36} />} title="这篇笔记还没有小标题" />}
    </Scrollbar>
  );
  const outgoing = (
    <Scrollbar height="100%" className="info-scroll" thumbColor="var(--animal-primary-color-active)">
      {analysis.links.length ? (
        <div className="link-list">
          {analysis.links.map((link) => (
            <div
              className="info-link-row"
              key={`${link.position}-${link.target}`}
              data-menu-context="link"
              data-link-target={link.target}
              data-link-kind={link.kind === 'wiki' ? 'wiki' : 'external'}
              data-note-id={link.kind === 'wiki' ? notesByName.get(link.target) : undefined}
              data-vault-id={vault.id}
              data-text={link.label}
              data-markdown={link.kind === 'wiki' ? `[[${link.target}]]` : `[${link.label}](${link.target})`}
            >
              <Button type="text" size="small" onClick={() => openLink(link)}>
                {link.kind === 'wiki' ? <Link2 size={16} /> : <ExternalLink size={16} />}
                <span>{link.label}</span>
              </Button>
              <div className="info-link-meta">
                <span>{link.section ?? '正文开头'}</span>
                {link.kind === 'wiki' && !notesByName.has(link.target) ? <span className="missing-link">未创建</span> : null}
              </div>
            </div>
          ))}
        </div>
      ) : <NoData size="small" variant="simple" icon={<Link2 size={36} />} title="当前笔记中没有链接" />}
    </Scrollbar>
  );
  const incoming = (
    <Scrollbar height="100%" className="info-scroll" thumbColor="var(--animal-primary-color-active)">
      {backlinks.length ? (
        <div className="link-list">
          {backlinks.map((link) => (
            <div
              className="info-link-row"
              key={`${link.note.id}-${link.section}`}
              data-menu-context="backlink"
              data-note-id={link.note.id}
              data-node-id={link.note.id}
              data-vault-id={vault.id}
            >
              <Button type="text" size="small" onClick={() => onOpenNote(link.note.id)}>
                <FileText size={16} /><span>{link.note.name}</span>
              </Button>
              <div className="info-link-meta">{link.section ?? link.path}</div>
            </div>
          ))}
        </div>
      ) : <NoData size="small" variant="simple" icon={<Share2 size={36} />} title="还没有其他笔记链接到这里" />}
    </Scrollbar>
  );

  const tabItems: { key: InfoTab; label: string; count: number; icon: ReactNode; content: ReactNode }[] = [
    { key: 'outline', label: '小标题', count: analysis.headings.length, icon: <List size={16} />, content: outline },
    { key: 'info', label: '链接', count: analysis.links.length, icon: <Link2 size={16} />, content: outgoing },
    { key: 'backlinks', label: '反向链接', count: backlinks.length, icon: <Share2 size={16} />, content: incoming },
  ];
  const activeTab = tabItems.find((item) => item.key === tab) ?? tabItems[0];

  return (
    <motion.aside
      className="right-panel"
      data-slot="panel"
      data-panel="info"
      aria-label="笔记信息"
      initial={motionInitial(motionDisabled, { x: 18 })}
      animate={{ x: 0 }}
      exit={{ x: 12 }}
    >
      <div className="right-panel-header">
        <strong>笔记信息</strong>
        <Tooltip title="收起笔记信息" placement="bottom"><Button type="text" size="small" className="right-panel-close" icon={<PanelRight size={16} />} aria-label="收起笔记信息" onClick={onClose} /></Tooltip>
      </div>
      <div className="right-panel-tabs">
        <div className="right-panel-tablist" role="tablist" aria-label="笔记信息分类">
          {tabItems.map((item, index) => (
            <Tooltip key={item.key} title={`${item.label} ${item.count}`} placement="bottom">
              <div
                id={`${tabPrefix}-tab-${item.key}`}
                className={`right-panel-tab${activeTab.key === item.key ? ' is-active' : ''}`}
                role="tab"
                aria-label={`${item.label} ${item.count}`}
                aria-selected={activeTab.key === item.key}
                aria-controls={`${tabPrefix}-panel-${item.key}`}
                tabIndex={activeTab.key === item.key ? 0 : -1}
                onClick={() => onTabChange(item.key)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    onTabChange(item.key);
                  }
                  if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
                    event.preventDefault();
                    const nextIndex = (index + (event.key === 'ArrowRight' ? 1 : -1) + tabItems.length) % tabItems.length;
                    onTabChange(tabItems[nextIndex].key);
                    const target = event.currentTarget.parentElement?.children[nextIndex] as HTMLElement | undefined;
                    target?.focus();
                  }
                }}
              >
                {item.icon}
              </div>
            </Tooltip>
          ))}
        </div>
        <AnimatePresence mode="wait" initial={false}>
          <motion.div
            className="right-panel-content"
            key={activeTab.key}
            id={`${tabPrefix}-panel-${activeTab.key}`}
            role="tabpanel"
            aria-labelledby={`${tabPrefix}-tab-${activeTab.key}`}
            initial={motionInitial(motionDisabled, { opacity: 0, y: 4 })}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -3 }}
          >
            {analysisError ? <p className="right-panel-error" role="alert">{analysisError}</p> : null}
            {activeTab.content}
          </motion.div>
        </AnimatePresence>
      </div>
      <PluginViews slot="rightPanel" />
    </motion.aside>
  );
}
