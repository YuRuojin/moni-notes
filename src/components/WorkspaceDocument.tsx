import { useRef, type RefObject } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { EditorPane } from './EditorPane';
import { RightPanel } from './RightPanel';
import { AppTooltip as Tooltip } from './AppTooltip';
import { useApp } from '../app/AppContext';
import { motionInitial, motionTransition } from '../app/motion';
import { DocumentTabs, type DocumentTab } from '../app/DocumentTabs';
import type { PresencePeer } from '../app/useVaultPresence';
import type { MarkdownEditorHandle } from '../editor/MarkdownEditor';
import type { AppSettings } from '../settings/model';
import type { InfoTab, NoteNode, Vault } from '../types';

interface WorkspaceDocumentProps {
  note: NoteNode;
  vault: Vault;
  path: string[];
  settings: AppSettings;
  rightPanelVisible: boolean;
  rightDrawer: boolean;
  tabs: DocumentTab[];
  peers: PresencePeer[];
  infoTab: InfoTab;
  onInfoTabChange: (tab: InfoTab) => void;
  onSelectTab: (noteId: string) => void;
  onCloseTab: (noteId: string) => void;
  onWikiLink: (target: string) => void;
  onOpenNote: (noteId: string) => void;
  onToggleRightPanel: () => void;
  onReady: () => void;
  editorRef?: RefObject<MarkdownEditorHandle | null>;
  onPasteFiles: (files: File[]) => Promise<void>;
  onImportImages: () => Promise<void>;
}

export function WorkspaceDocument({ note, vault, path, settings, rightPanelVisible, rightDrawer, tabs, peers, infoTab, onInfoTabChange, onSelectTab, onCloseTab, onWikiLink, onOpenNote, onToggleRightPanel, onReady, editorRef: providedEditorRef, onPasteFiles, onImportImages }: WorkspaceDocumentProps) {
  const internalEditorRef = useRef<MarkdownEditorHandle>(null);
  const editorRef = providedEditorRef ?? internalEditorRef;
  const { motionDisabled } = useApp();
  const peerViews = peers.filter((peer) => peer.documentId === note.id);
  const otherViews = peers.filter((peer) => peer.documentId !== note.id);
  const showPresence = vault.type === 'team' && settings.appearance.showCollaborators && peers.length > 0;
  return (
    <div className="document-workspace">
      <div className="document-editor-column">
        {settings.appearance.showDocumentTabs && tabs.length ? (
          <div className="document-tabs-bar">
            <DocumentTabs vaultId={vault.id} tabs={tabs} activeId={note.id} onSelect={onSelectTab} onClose={onCloseTab} />
          </div>
        ) : null}
        <section className="workspace-content" data-slot="content">
          <EditorPane
            note={note}
            vault={vault}
            path={path}
            settings={settings}
            editorRef={editorRef}
            onWikiLink={onWikiLink}
            onPasteFiles={onPasteFiles}
            onImportImages={onImportImages}
            onReady={onReady}
          />
        </section>
      </div>
      {rightDrawer && rightPanelVisible ? <button type="button" className="right-panel-drawer-backdrop" aria-label="关闭笔记信息" onClick={onToggleRightPanel} /> : null}
      <div className={`right-panel-column${rightDrawer ? ' is-drawer' : ''}${showPresence ? ' has-presence' : ''}`}>
        {showPresence ? (
          <div className="document-presence-bar" aria-label="正在查看这个仓库的其他参与者">
            <div className="document-presence">
              {peerViews.map((peer) => (
                <Tooltip key={peer.clientId} title={`${peer.name} 正在查看这篇笔记`}>
                  <span className="presence-avatar is-here" style={{ background: peer.color }}>{peer.name.slice(0, 1)}</span>
                </Tooltip>
              ))}
              {otherViews.map((peer) => (
                <Tooltip key={peer.clientId} title={`${peer.name} 正在查看仓库中的其他笔记`}>
                  <span className="presence-avatar" style={{ background: peer.color }}>{peer.name.slice(0, 1)}</span>
                </Tooltip>
              ))}
            </div>
          </div>
        ) : null}
        <AnimatePresence initial={false}>
          {rightPanelVisible ? (
            <motion.div
              key="note-information"
              className="right-panel-frame"
              initial={motionInitial(motionDisabled, { width: 0, marginLeft: 0 })}
              animate={{ width: 292, marginLeft: 14 }}
              exit={{ width: 0, marginLeft: 0 }}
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
    </div>
  );
}
