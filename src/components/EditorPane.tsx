import { useEffect, useRef, useState, type RefObject } from 'react';
import { Button } from 'animal-island-ui';
import { AppTooltip as Tooltip } from './AppTooltip';
import {
  Bold,
  Code,
  Download,
  FileText,
  Heading2,
  Highlighter,
  Image,
  Italic,
  Link2,
  List,
  ListChecks,
  ListOrdered,
  Quote,
  Redo2,
  SquareCode,
  Strikethrough,
  Undo2,
} from 'lucide-react';
import dayjs from 'dayjs';
import { MarkdownEditor, type MarkdownEditorHandle } from '../editor/MarkdownEditor';
import type { EditorCommand } from '../editor/commands';
import { getSessionSnapshot, openDocument, subscribeToSession } from '../lib/documentStore';
import { failureMessage } from '../lib/vaultApi';
import type { NoteNode, Vault } from '../types';
import type { AppSettings } from '../settings/model';
import { primaryBinding } from '../commands/registry';
import { isMobilePlatform } from '../lib/platform';

interface EditorPaneProps {
  note: NoteNode;
  vault: Vault;
  path: string[];
  settings: AppSettings;
  editorRef?: RefObject<MarkdownEditorHandle | null>;
  onWikiLink: (target: string) => void;
  onPasteFiles: (files: File[]) => Promise<void>;
  onImportImages: () => Promise<void>;
  onReady: () => void;
}

const formattingTools: { command: EditorCommand; label: string; icon: React.ReactNode }[] = [
  { command: 'bold', label: '粗体', icon: <Bold size={18} /> },
  { command: 'italic', label: '斜体', icon: <Italic size={18} /> },
  { command: 'strikethrough', label: '删除线', icon: <Strikethrough size={18} /> },
  { command: 'highlight', label: '高亮', icon: <Highlighter size={18} /> },
  { command: 'inlineCode', label: '行内代码', icon: <Code size={18} /> },
  { command: 'link', label: '链接', icon: <Link2 size={18} /> },
];

const blockTools: { command: EditorCommand; label: string; icon: React.ReactNode }[] = [
  { command: 'heading', label: '二级标题', icon: <Heading2 size={18} /> },
  { command: 'bulletList', label: '无序列表', icon: <List size={18} /> },
  { command: 'orderedList', label: '有序列表', icon: <ListOrdered size={18} /> },
  { command: 'taskList', label: '任务列表', icon: <ListChecks size={18} /> },
  { command: 'quote', label: '引用', icon: <Quote size={18} /> },
  { command: 'codeBlock', label: '代码块', icon: <SquareCode size={18} /> },
];

export function EditorPane({ note, vault, path, settings, editorRef: providedEditorRef, onWikiLink, onPasteFiles, onImportImages, onReady }: EditorPaneProps) {
  const internalEditorRef = useRef<MarkdownEditorHandle>(null);
  const editorRef = providedEditorRef ?? internalEditorRef;
  const scrollbarRailRef = useRef<HTMLDivElement>(null);
  const [updatedAt, setUpdatedAt] = useState<string | null>(null);
  const [characters, setCharacters] = useState(0);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const unsubscribe = subscribeToSession(note.id, (snapshot) => {
      setUpdatedAt(snapshot.updatedAt);
      setSaveError(snapshot.error);
      if (snapshot.status === 'saved') {
        void openDocument(note).then((session) => {
          if (active) setCharacters(session.text.toString().replace(/\s/g, '').length);
        }).catch((error: unknown) => {
          if (active) setSaveError(failureMessage(error));
        });
      }
    });
    void openDocument(note).then((session) => {
      if (!active) return;
      const snapshot = getSessionSnapshot(session);
      setUpdatedAt(snapshot.updatedAt);
      setSaveError(snapshot.error);
      setCharacters(session.text.toString().replace(/\s/g, '').length);
    }).catch((error: unknown) => {
      if (active) setSaveError(failureMessage(error));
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
              <span className="document-title-icon"><FileText size={22} /></span>
              <h1>{note.name}</h1>
            </div>
          ) : <div />}
          <div className="document-actions">
            <Tooltip title="导出 Markdown 文件">
              <Button type="text" size="small" icon={<Download size={18} />} onClick={() => void exportNote()}>导出</Button>
            </Tooltip>
          </div>
        </div>
      </header>
      <div className="editor-toolbar" role="toolbar" aria-label="Markdown 格式" data-slot="toolbar">
        <div className="toolbar-group">
          <Tooltip title={`撤销 ${primaryBinding(settings, 'editor.undo')}`}><Button type="text" size="small" icon={<Undo2 size={18} />} aria-label="撤销" onClick={() => editorRef.current?.undo()} /></Tooltip>
          <Tooltip title={`重做 ${primaryBinding(settings, 'editor.redo')}`}><Button type="text" size="small" icon={<Redo2 size={18} />} aria-label="重做" onClick={() => editorRef.current?.redo()} /></Tooltip>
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
              <Button type="text" size="small" icon={tool.icon} aria-label={tool.label} onClick={() => editorRef.current?.execute(tool.command)} />
            </Tooltip>
          ))}
          {isMobilePlatform() ? <Tooltip title="导入图片"><Button type="text" size="small" icon={<Image size={18} />} aria-label="导入图片" onClick={() => void onImportImages()} /></Tooltip> : null}
        </div>
      </div>
      <div className="editor-page">
        <div className="editor-page-inner">
          <MarkdownEditor ref={editorRef} note={note} settings={settings} onWikiLink={onWikiLink} onPasteFiles={onPasteFiles} scrollbarRail={scrollbarRailRef} onReady={onReady} />
        </div>
        <div className="editor-scrollbar-rail" data-slot="scrollbar-track" ref={scrollbarRailRef} />
      </div>
      <footer className="editor-statusbar">
        <span>{characters} 字符</span>
        {saveError ? <span className="editor-save-error" role="alert">{saveError}</span> : <span>{updatedAt ? `保存于 ${dayjs(updatedAt).format('HH:mm')}` : '尚未修改'} · Markdown</span>}
      </footer>
    </main>
  );
}
