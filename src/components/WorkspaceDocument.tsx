import { useRef, type RefObject } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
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
  editorRef?: RefObject<MarkdownEditorHandle | null>;
  onPasteFiles: (files: File[]) => Promise<void>;
}

export function WorkspaceDocument({ note, vault, path, settings, onWikiLink, onOpenNote, onToggleRightPanel, editorRef: providedEditorRef, onPasteFiles }: WorkspaceDocumentProps) {
  const internalEditorRef = useRef<MarkdownEditorHandle>(null);
  const editorRef = providedEditorRef ?? internalEditorRef;
  const reduceMotion = useReducedMotion();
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
          onPasteFiles={onPasteFiles}
        />
      </section>
      <AnimatePresence initial={false}>
        {settings.appearance.showRightPanel ? (
          <motion.div
            key="note-information"
            className="right-panel-frame"
            initial={{ width: 0, marginLeft: 0, opacity: 0 }}
            animate={{ width: 292, marginLeft: 14, opacity: 1 }}
            exit={{ width: 0, marginLeft: 0, opacity: 0 }}
            transition={{ duration: reduceMotion ? 0 : 0.25 }}
          >
            <RightPanel
              note={note}
              vault={vault}
              lowPowerMode={settings.appearance.lowPowerMode}
              onReveal={(position) => editorRef.current?.reveal(position)}
              onWikiLink={onWikiLink}
              onOpenNote={onOpenNote}
              onClose={onToggleRightPanel}
            />
          </motion.div>
        ) : null}
      </AnimatePresence>
    </div>
  );
}
