import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';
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
import { yCollab, yUndoManagerKeymap } from 'y-codemirror.next';
import type * as Y from 'yjs';
import { openDocument } from '../lib/documentStore';
import type { NoteNode } from '../types';
import type { AppSettings } from '../settings/model';
import { livePreview, markdownSyntaxExtensions } from './livePreview';
import { runEditorCommand, type EditorCommand } from './commands';

export interface MarkdownEditorHandle {
  execute: (command: EditorCommand) => void;
  undo: () => void;
  redo: () => void;
  focus: () => void;
  reveal: (position: number) => void;
}

interface MarkdownEditorProps {
  note: NoteNode;
  settings: AppSettings;
  onWikiLink: (target: string) => void;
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

export const MarkdownEditor = forwardRef<MarkdownEditorHandle, MarkdownEditorProps>(function MarkdownEditor(
  { note, settings, onWikiLink },
  ref,
) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const undoManagerRef = useRef<Y.UndoManager | null>(null);
  const wikiLinkHandler = useRef(onWikiLink);
  const settingsRef = useRef(settings);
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
  settingsRef.current = settings;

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
        parts.preview.reconfigure(current.mode === 'live' ? livePreview((target) => wikiLinkHandler.current(target)) : []),
        parts.keys.reconfigure(keymap.of([
          ...yUndoManagerKeymap,
          ...(current.smartLists ? markdownKeymap : []),
          ...(current.autoCloseBrackets ? closeBracketsKeymap : []),
          indentWithTab,
          ...defaultKeymap,
        ])),
        parts.spellcheck.reconfigure(EditorView.contentAttributes.of({ spellcheck: String(current.spellcheck), 'aria-label': `${note.name} 正文` })),
      ],
    });
  }, [settings.editor]);

  useEffect(() => {
    let disposed = false;
    let view: EditorView | null = null;
    void openDocument(note).then((session) => {
      if (disposed || !hostRef.current) return;
      const current = settingsRef.current.editor;
      const parts = compartments.current;
      undoManagerRef.current = session.undoManager;
      view = new EditorView({
        parent: hostRef.current,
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
            parts.preview.of(current.mode === 'live' ? livePreview((target) => wikiLinkHandler.current(target)) : []),
            parts.keys.of(keymap.of([
              ...yUndoManagerKeymap,
              ...(current.smartLists ? markdownKeymap : []),
              ...(current.autoCloseBrackets ? closeBracketsKeymap : []),
              indentWithTab,
              ...defaultKeymap,
            ])),
            parts.spellcheck.of(EditorView.contentAttributes.of({ spellcheck: String(current.spellcheck), 'aria-label': `${note.name} 正文` })),
            yCollab(session.text, null, { undoManager: session.undoManager }),
          ],
        }),
      });
      viewRef.current = view;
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
      style={{ '--moni-editor-font-size': `${settings.editor.fontSize}px` } as React.CSSProperties}
    />
  );
});
