import { useEffect, useRef, useState, type RefObject } from 'react';
import { Button, Tag, Tooltip } from 'animal-island-ui';
import { motion } from 'motion/react';
import {
  BoldIcon,
  CheckCircleIcon,
  CodeIcon,
  DownloadIcon,
  FileTextIcon,
  HighlighterIcon,
  ItalicIcon,
  LinkIcon,
  ListCheckIcon,
  ListIcon,
  QuoteIcon,
  RedoIcon,
  StrikethroughIcon,
  UndoIcon,
} from 'naive-icons';
import dayjs from 'dayjs';
import { MarkdownEditor, type MarkdownEditorHandle } from '../editor/MarkdownEditor';
import type { EditorCommand } from '../editor/commands';
import { getSessionSnapshot, openDocument, subscribeToSession } from '../lib/documentStore';
import type { NoteNode, SaveStatus, Vault } from '../types';
import type { AppSettings } from '../settings/model';

interface EditorPaneProps {
  note: NoteNode;
  vault: Vault;
  path: string[];
  settings: AppSettings;
  editorRef?: RefObject<MarkdownEditorHandle | null>;
  onWikiLink: (target: string) => void;
}

const formattingTools: { command: EditorCommand; label: string; icon: React.ReactNode }[] = [
  { command: 'bold', label: '粗体', icon: <BoldIcon size={18} /> },
  { command: 'italic', label: '斜体', icon: <ItalicIcon size={18} /> },
  { command: 'strikethrough', label: '删除线', icon: <StrikethroughIcon size={18} /> },
  { command: 'highlight', label: '高亮', icon: <HighlighterIcon size={18} /> },
  { command: 'inlineCode', label: '行内代码', icon: <CodeIcon size={18} /> },
  { command: 'link', label: '链接', icon: <LinkIcon size={18} /> },
];

const blockTools: { command: EditorCommand; label: string; icon: React.ReactNode; text?: string }[] = [
  { command: 'heading', label: '二级标题', icon: null, text: 'H2' },
  { command: 'bulletList', label: '无序列表', icon: <ListIcon size={18} /> },
  { command: 'orderedList', label: '有序列表', icon: null, text: '1.' },
  { command: 'taskList', label: '任务列表', icon: <ListCheckIcon size={18} /> },
  { command: 'quote', label: '引用', icon: <QuoteIcon size={18} /> },
  { command: 'codeBlock', label: '代码块', icon: null, text: '{ }' },
];

export function EditorPane({ note, vault, path, settings, editorRef: providedEditorRef, onWikiLink }: EditorPaneProps) {
  const internalEditorRef = useRef<MarkdownEditorHandle>(null);
  const editorRef = providedEditorRef ?? internalEditorRef;
  const [status, setStatus] = useState<SaveStatus>('saved');
  const [updatedAt, setUpdatedAt] = useState<string | null>(null);
  const [characters, setCharacters] = useState(0);

  useEffect(() => {
    let active = true;
    const unsubscribe = subscribeToSession(note.id, (snapshot) => {
      setStatus(snapshot.status);
      setUpdatedAt(snapshot.updatedAt);
      if (snapshot.status === 'saved') {
        void openDocument(note).then((session) => {
          if (active) setCharacters(session.text.toString().replace(/\s/g, '').length);
        });
      }
    });
    void openDocument(note).then((session) => {
      if (!active) return;
      const snapshot = getSessionSnapshot(session);
      setStatus(snapshot.status);
      setUpdatedAt(snapshot.updatedAt);
      setCharacters(session.text.toString().replace(/\s/g, '').length);
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [note]);

  async function exportNote() {
    const session = await openDocument(note);
    const blob = new Blob([session.text.toString()], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `${note.name}.md`;
    anchor.click();
    URL.revokeObjectURL(url);
  }

  return (
    <main className="editor-pane">
      <header className={`document-header${settings.appearance.showPageTitle ? '' : ' without-title'}`}>
        <div className="breadcrumb" aria-label="文档路径">
          <span>{vault.name}</span>
          {path.slice(0, -1).map((part) => <span key={part}>{part}</span>)}
        </div>
        <div className="document-title-row">
          {settings.appearance.showPageTitle ? (
            <div className="document-title-group">
              <span className="document-title-icon"><FileTextIcon size={23} /></span>
              <h1>{note.name}</h1>
            </div>
          ) : <div />}
          <div className="document-actions">
            <motion.span
              className="save-status"
              key={status}
              initial={{ opacity: 0, scale: 0.94 }}
              animate={{ opacity: 1, scale: 1 }}
              transition={{ duration: 0.2, ease: [0.4, 0, 0.2, 1] }}
            >
              <Tag color={status === 'saved' ? 'app-teal' : 'app-yellow'} variant="soft" size="small">
                {status === 'saved' ? <CheckCircleIcon size={13} /> : null}
                {status === 'saved' ? '本地已保存' : '正在保存'}
              </Tag>
            </motion.span>
            <Tooltip title="导出 Markdown 文件">
              <Button type="text" size="small" icon={<DownloadIcon size={18} />} onClick={() => void exportNote()}>导出</Button>
            </Tooltip>
          </div>
        </div>
      </header>
      <div className="editor-toolbar" role="toolbar" aria-label="Markdown 格式">
        <div className="toolbar-group">
          <Tooltip title="撤销 Ctrl+Z"><Button type="text" size="small" icon={<UndoIcon size={18} />} aria-label="撤销" onClick={() => editorRef.current?.undo()} /></Tooltip>
          <Tooltip title="重做 Ctrl+Y"><Button type="text" size="small" icon={<RedoIcon size={18} />} aria-label="重做" onClick={() => editorRef.current?.redo()} /></Tooltip>
        </div>
        <span className="toolbar-divider" />
        <div className="toolbar-group">
          {formattingTools.map((tool) => (
            <Tooltip title={tool.label} key={tool.command}>
              <Button type="text" size="small" icon={tool.icon} aria-label={tool.label} onClick={() => editorRef.current?.execute(tool.command)} />
            </Tooltip>
          ))}
        </div>
        <span className="toolbar-divider" />
        <div className="toolbar-group">
          {blockTools.map((tool) => (
            <Tooltip title={tool.label} key={tool.command}>
              <Button type="text" size="small" icon={tool.icon} aria-label={tool.label} onClick={() => editorRef.current?.execute(tool.command)}>
                {tool.text}
              </Button>
            </Tooltip>
          ))}
        </div>
      </div>
      <div className="editor-page">
        <div className="editor-page-inner">
          <MarkdownEditor ref={editorRef} note={note} settings={settings} onWikiLink={onWikiLink} />
        </div>
      </div>
      <footer className="editor-statusbar">
        <span>{characters} 字符</span>
        <span>{updatedAt ? `保存于 ${dayjs(updatedAt).format('HH:mm')}` : '尚未修改'} · Markdown</span>
      </footer>
    </main>
  );
}
