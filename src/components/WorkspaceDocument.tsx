import { useRef, type RefObject } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { EditorPane } from './EditorPane';
import { RightPanel } from './RightPanel';
import { useApp } from '../app/AppContext';
import { motionInitial, motionTransition } from '../app/motion';
import type { MarkdownEditorHandle } from '../editor/MarkdownEditor';
import type { AppSettings } from '../settings/model';
import type { InfoTab, NoteNode, Vault } from '../types';

interface WorkspaceDocumentProps {
  note: NoteNode;
  vault: Vault;
  path: string[];
  settings: AppSettings;
  infoTab: InfoTab;
  onInfoTabChange: (tab: InfoTab) => void;
  onWikiLink: (target: string) => void;
  onOpenNote: (noteId: string) => void;
  onToggleRightPanel: () => void;
  onReady: () => void;
  editorRef?: RefObject<MarkdownEditorHandle | null>;
  onPasteFiles: (files: File[]) => Promise<void>;
}

export function WorkspaceDocument({ note, vault, path, settings, infoTab, onInfoTabChange, onWikiLink, onOpenNote, onToggleRightPanel, onReady, editorRef: providedEditorRef, onPasteFiles }: WorkspaceDocumentProps) {
  const internalEditorRef = useRef<MarkdownEditorHandle>(null);
  const editorRef = providedEditorRef ?? internalEditorRef;
  const { motionDisabled } = useApp();
  return (
    <div className="document-workspace">
      <section className="workspace-content" data-slot="content">
        <EditorPane
          note={note}
          vault={vault}
          path={path}
          settings={settings}
          editorRef={editorRef}
          onWikiLink={onWikiLink}
          onPasteFiles={onPasteFiles}
          onReady={onReady}
        />
      </section>
      <AnimatePresence initial={false}>
        {settings.appearance.showRightPanel ? (
          <motion.div
            key="note-information"
            className="right-panel-frame"
            initial={motionInitial(motionDisabled, { width: 0, marginLeft: 0, opacity: 0 })}
            animate={{ width: 292, marginLeft: 14, opacity: 1 }}
            exit={{ width: 0, marginLeft: 0, opacity: 0 }}
            transition={motionTransition(motionDisabled, { type: 'spring', duration: 0.42, bounce: 0.22 })}
          >
            <RightPanel
              note={note}
              vault={vault}
              lowPowerMode={settings.appearance.lowPowerMode}
              tab={infoTab}
              onTabChange={onInfoTabChange}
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
