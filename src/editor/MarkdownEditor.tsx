import { forwardRef, useEffect, useImperativeHandle, useRef, useState, type RefObject } from 'react';
import { Compartment, EditorState } from '@codemirror/state';
import {
  EditorView,
  drawSelection,
  dropCursor,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  placeholder,
} from '@codemirror/view';
import { defaultKeymap, indentWithTab } from '@codemirror/commands';
import { HighlightStyle, indentUnit, syntaxHighlighting } from '@codemirror/language';
import { markdown, markdownKeymap } from '@codemirror/lang-markdown';
import { closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete';
import { indentationMarkers } from '@replit/codemirror-indentation-markers';
import { tags } from '@lezer/highlight';
import { yCollab } from 'y-codemirror.next';
import type * as Y from 'yjs';
import { openDocument } from '../lib/documentStore';
import { failureMessage } from '../lib/vaultApi';
import type { NoteNode } from '../types';
import type { AppSettings } from '../settings/model';
import { livePreview, markdownSyntaxExtensions } from './livePreview';
import { runEditorCommand, type EditorCommand } from './commands';
import { bindingsFor, type CommandId } from '../commands/registry';
import { editorScrollbar } from './editorScrollbar';
import './editorScrollbar.css';

export interface MarkdownEditorHandle {
  execute: (command: EditorCommand) => void;
  undo: () => void;
  redo: () => void;
  canUndo: () => boolean;
  canRedo: () => boolean;
  hasSelection: () => boolean;
  selectedText: () => string;
  deleteSelection: () => void;
  replaceSelection: (text: string) => void;
  selectAll: () => void;
  focus: () => void;
  reveal: (position: number) => void;
}

interface MarkdownEditorProps {
  note: NoteNode;
  settings: AppSettings;
  onWikiLink: (target: string) => void;
  onPasteFiles: (files: File[]) => Promise<void>;
  scrollbarRail: RefObject<HTMLDivElement | null>;
  /** 编辑器视图创建完成、正文可以输入时调用一次。 */
  onReady?: () => void;
}

const highlightStyle = HighlightStyle.define([
  { tag: tags.keyword, color: 'var(--animal-primary-color-active)', fontWeight: '700' },
  { tag: tags.string, color: 'var(--animal-success-color)' },
  { tag: tags.number, color: 'var(--animal-warning-color-active)' },
  { tag: tags.comment, color: 'var(--animal-text-color-disabled)', fontStyle: 'italic' },
  { tag: tags.function(tags.variableName), color: 'var(--animal-primary-color-active)' },
  { tag: tags.propertyName, color: 'var(--animal-primary-color-active)' },
  { tag: tags.operator, color: 'var(--animal-text-color-secondary)' },
]);

const editorTheme = EditorView.theme({
  '&': {
    height: '100%',
    backgroundColor: 'transparent',
    color: 'var(--animal-text-color)',
    fontSize: 'var(--moni-editor-font-size, 16px)',
  },
  '.cm-content': {
    padding: '24px 0 80px',
    caretColor: 'var(--animal-primary-color-active)',
    fontFamily: 'var(--animal-font-family)',
  },
  '.cm-scroller': {
    fontFamily: 'var(--animal-font-family)',
    lineHeight: '1.85',
  },
  '.cm-line': { padding: '0' },
  '&.cm-focused': { outline: 'none' },
  '.cm-selectionBackground': { backgroundColor: 'var(--animal-primary-color-bg)' },
  '&.cm-focused .cm-selectionBackground': { backgroundColor: 'var(--animal-primary-color-bg)' },
  '.cm-cursor': { borderLeftColor: 'var(--animal-primary-color-active)', borderLeftWidth: '2px' },
  '.cm-selectionMatch': { backgroundColor: 'var(--animal-warning-color-bg)' },
  '.cm-placeholder': { color: 'var(--animal-text-color-disabled)' },
  '.cm-gutters': {
    backgroundColor: 'var(--moni-footer)',
    color: 'var(--animal-text-color-secondary)',
    borderRightColor: 'var(--animal-border-color-light)',
  },
});

function codeMirrorBinding(binding: string) {
  return binding.split('+').map((part) => part.length === 1 ? part.toLowerCase() : part).join('-');
}

function configuredCommandKeymap(settings: AppSettings, execute: (command: CommandId) => void) {
  const commands: CommandId[] = ['editor.undo', 'editor.redo', 'editor.bold', 'editor.italic', 'editor.link'];
  return commands.flatMap((command) => bindingsFor(settings, command).map((binding) => ({
    key: codeMirrorBinding(binding),
    run: () => {
      execute(command);
      return true;
    },
  })));
}

export const MarkdownEditor = forwardRef<MarkdownEditorHandle, MarkdownEditorProps>(function MarkdownEditor(
  { note, settings, onWikiLink, onPasteFiles, scrollbarRail, onReady },
  ref,
) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const undoManagerRef = useRef<Y.UndoManager | null>(null);
  const wikiLinkHandler = useRef(onWikiLink);
  const readyHandler = useRef(onReady);
  const settingsRef = useRef(settings);
  // 正文读取失败时在编辑器位置显示原因，编辑器区域保持空白无法说明问题
  const [loadError, setLoadError] = useState<string | null>(null);
  const compartments = useRef({
    lines: new Compartment(),
    wrapping: new Compartment(),
    indent: new Compartment(),
    guides: new Compartment(),
    brackets: new Compartment(),
    preview: new Compartment(),
    keys: new Compartment(),
    spellcheck: new Compartment(),
  });
  wikiLinkHandler.current = onWikiLink;
  readyHandler.current = onReady;
  settingsRef.current = settings;

  function executeConfiguredCommand(command: CommandId) {
    if (command === 'editor.undo') undoManagerRef.current?.undo();
    else if (command === 'editor.redo') undoManagerRef.current?.redo();
    else if (viewRef.current) runEditorCommand(viewRef.current, command.replace('editor.', '') as EditorCommand, settingsRef.current.files.useWikiLinks);
    viewRef.current?.focus();
  }

  useImperativeHandle(ref, () => ({
    execute(command) {
      if (viewRef.current) runEditorCommand(viewRef.current, command, settingsRef.current.files.useWikiLinks);
    },
    undo() {
      undoManagerRef.current?.undo();
      viewRef.current?.focus();
    },
    redo() {
      undoManagerRef.current?.redo();
      viewRef.current?.focus();
    },
    canUndo() {
      return undoManagerRef.current?.canUndo() ?? false;
    },
    canRedo() {
      return undoManagerRef.current?.canRedo() ?? false;
    },
    hasSelection() {
      const view = viewRef.current;
      return view ? !view.state.selection.main.empty : false;
    },
    selectedText() {
      const view = viewRef.current;
      if (!view) return '';
      const range = view.state.selection.main;
      return view.state.sliceDoc(range.from, range.to);
    },
    deleteSelection() {
      const view = viewRef.current;
      if (!view || view.state.selection.main.empty) return;
      view.dispatch(view.state.replaceSelection(''));
      view.focus();
    },
    replaceSelection(text) {
      const view = viewRef.current;
      if (!view) throw new Error('编辑器尚未准备好。');
      view.dispatch(view.state.replaceSelection(text));
      view.focus();
    },
    selectAll() {
      const view = viewRef.current;
      if (!view) return;
      view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } });
      view.focus();
    },
    focus() {
      viewRef.current?.focus();
    },
    reveal(position) {
      const view = viewRef.current;
      if (!view) return;
      const anchor = Math.max(0, Math.min(position, view.state.doc.length));
      view.dispatch({ selection: { anchor }, effects: EditorView.scrollIntoView(anchor, { y: 'start', yMargin: 80 }) });
      view.focus();
    },
  }), []);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = settings.editor;
    const parts = compartments.current;
    view.dispatch({
      effects: [
        parts.lines.reconfigure(current.lineNumbers ? lineNumbers() : []),
        parts.wrapping.reconfigure(current.wordWrap ? EditorView.lineWrapping : []),
        parts.indent.reconfigure([
          EditorState.tabSize.of(current.tabSize),
          indentUnit.of(current.useTabs ? '\t' : ' '.repeat(current.tabSize)),
        ]),
        parts.guides.reconfigure(current.indentationGuides ? indentationMarkers({
          colors: {
            light: 'var(--animal-border-color-light)',
            dark: 'var(--animal-border-color-light)',
            activeLight: 'var(--animal-primary-color)',
            activeDark: 'var(--animal-primary-color)',
          },
        }) : []),
        parts.brackets.reconfigure(current.autoCloseBrackets ? closeBrackets() : []),
        parts.preview.reconfigure(current.mode === 'live' ? livePreview((target) => wikiLinkHandler.current(target), { vaultId: note.vaultId, noteId: note.id }) : []),
        parts.keys.reconfigure(keymap.of([
          ...configuredCommandKeymap(settingsRef.current, executeConfiguredCommand),
          ...(current.smartLists ? markdownKeymap : []),
          ...(current.autoCloseBrackets ? closeBracketsKeymap : []),
          indentWithTab,
          ...defaultKeymap,
        ])),
        parts.spellcheck.reconfigure(EditorView.contentAttributes.of({ spellcheck: String(current.spellcheck), 'aria-label': `${note.name} 正文` })),
      ],
    });
  }, [settings.editor, settings.shortcuts]);

  useEffect(() => {
    let disposed = false;
    let view: EditorView | null = null;
    setLoadError(null);
    void openDocument(note).then((session) => {
      const host = hostRef.current;
      const rail = scrollbarRail.current;
      if (disposed || !host || !rail) return;
      const current = settingsRef.current.editor;
      const parts = compartments.current;
      undoManagerRef.current = session.undoManager;
      view = new EditorView({
        parent: host,
        state: EditorState.create({
          doc: session.text.toString(),
          selection: { anchor: 0 },
          extensions: [
            highlightSpecialChars(),
            drawSelection(),
            dropCursor(),
            EditorState.allowMultipleSelections.of(true),
            parts.lines.of(current.lineNumbers ? lineNumbers() : []),
            parts.wrapping.of(current.wordWrap ? EditorView.lineWrapping : []),
            parts.indent.of([
              EditorState.tabSize.of(current.tabSize),
              indentUnit.of(current.useTabs ? '\t' : ' '.repeat(current.tabSize)),
            ]),
            parts.guides.of(current.indentationGuides ? indentationMarkers() : []),
            parts.brackets.of(current.autoCloseBrackets ? closeBrackets() : []),
            placeholder('从一个想法开始……'),
            markdown({ extensions: markdownSyntaxExtensions }),
            syntaxHighlighting(highlightStyle),
            editorTheme,
            editorScrollbar(host, rail),
            parts.preview.of(current.mode === 'live' ? livePreview((target) => wikiLinkHandler.current(target), { vaultId: note.vaultId, noteId: note.id }) : []),
            parts.keys.of(keymap.of([
              ...configuredCommandKeymap(settingsRef.current, executeConfiguredCommand),
              ...(current.smartLists ? markdownKeymap : []),
              ...(current.autoCloseBrackets ? closeBracketsKeymap : []),
              indentWithTab,
              ...defaultKeymap,
            ])),
            parts.spellcheck.of(EditorView.contentAttributes.of({ spellcheck: String(current.spellcheck), 'aria-label': `${note.name} 正文` })),
            EditorView.domEventHandlers({
              paste(event) {
                const files = Array.from(event.clipboardData?.files ?? []);
                if (!files.length) return false;
                event.preventDefault();
                void onPasteFiles(files);
                return true;
              },
            }),
            yCollab(session.text, null, { undoManager: session.undoManager }),
          ],
        }),
      });
      viewRef.current = view;
      readyHandler.current?.();
    }).catch((error: unknown) => {
      if (!disposed) setLoadError(failureMessage(error));
    });
    return () => {
      disposed = true;
      view?.destroy();
      viewRef.current = null;
      undoManagerRef.current = null;
    };
  }, [note]);

  return (
    <div
      className="markdown-editor"
      ref={hostRef}
      data-menu-context="editor"
      data-shortcut-scope="editor"
      data-document-id={note.id}
      style={{ '--moni-editor-font-size': `${settings.editor.fontSize}px` } as React.CSSProperties}
    >
      {loadError ? (
        <div className="document-load-error" role="alert">
          <strong>正文无法读取</strong>
          <p>{loadError}</p>
        </div>
      ) : null}
    </div>
  );
});
