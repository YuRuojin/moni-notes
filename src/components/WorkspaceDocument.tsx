import { useRef } from 'react';
import { EditorPane } from './EditorPane';
import { RightPanel } from './RightPanel';
import type { MarkdownEditorHandle } from '../editor/MarkdownEditor';
import type { AppSettings } from '../settings/model';
import type { NoteNode, Vault } from '../types';

interface WorkspaceDocumentProps {
  note: NoteNode;
  vault: Vault;
  path: string[];
  settings: AppSettings;
  onWikiLink: (target: string) => void;
  onOpenNote: (noteId: string) => void;
  onToggleRightPanel: () => void;
}

export function WorkspaceDocument({ note, vault, path, settings, onWikiLink, onOpenNote, onToggleRightPanel }: WorkspaceDocumentProps) {
  const editorRef = useRef<MarkdownEditorHandle>(null);
  return (
    <div className="document-workspace">
      <section className="workspace-content">
        <EditorPane
          note={note}
          vault={vault}
          path={path}
          settings={settings}
          editorRef={editorRef}
          onWikiLink={onWikiLink}
        />
      </section>
      {settings.appearance.showRightPanel ? (
        <RightPanel
          note={note}
          vault={vault}
          lowPowerMode={settings.appearance.lowPowerMode}
          onReveal={(position) => editorRef.current?.reveal(position)}
          onWikiLink={onWikiLink}
          onOpenNote={onOpenNote}
          onClose={onToggleRightPanel}
        />
      ) : null}
    </div>
  );
}
