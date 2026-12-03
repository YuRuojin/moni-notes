import type { ChangeSpec, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';

export type EditorCommand =
  | 'bold'
  | 'italic'
  | 'strikethrough'
  | 'highlight'
  | 'inlineCode'
  | 'heading'
  | 'bulletList'
  | 'orderedList'
  | 'taskList'
  | 'quote'
  | 'link'
  | 'codeBlock';

const wrappers: Partial<Record<EditorCommand, string>> = {
  bold: '**',
  italic: '*',
  strikethrough: '~~',
  highlight: '==',
  inlineCode: '`',
};

function toggleInline(view: EditorView, marker: string) {
  const range = view.state.selection.main;
  const selected = view.state.sliceDoc(range.from, range.to);
  const hasMarkers = view.state.sliceDoc(Math.max(0, range.from - marker.length), range.from) === marker
    && view.state.sliceDoc(range.to, Math.min(view.state.doc.length, range.to + marker.length)) === marker;
  if (hasMarkers) {
    view.dispatch({
      changes: [
        { from: range.from - marker.length, to: range.from, insert: '' },
        { from: range.to, to: range.to + marker.length, insert: '' },
      ],
      selection: { anchor: range.from - marker.length, head: range.to - marker.length },
    });
  } else {
    view.dispatch({
      changes: { from: range.from, to: range.to, insert: `${marker}${selected}${marker}` },
      selection: { anchor: range.from + marker.length, head: range.to + marker.length },
    });
  }
}

function toggleLink(view: EditorView, useWikiLinks: boolean) {
  const range = view.state.selection.main;
  const selected = view.state.sliceDoc(range.from, range.to) || '链接文字';
  const insert = useWikiLinks ? `[[${selected}]]` : `[${selected}](https://)`;
  view.dispatch({
    changes: { from: range.from, to: range.to, insert },
    selection: { anchor: range.from + 1, head: range.from + 1 + selected.length },
  });
}

function toggleCodeBlock(view: EditorView) {
  const range = view.state.selection.main;
  const selected = view.state.sliceDoc(range.from, range.to);
  const insert = `\`\`\`\n${selected}\n\`\`\``;
  view.dispatch({
    changes: { from: range.from, to: range.to, insert },
    selection: { anchor: range.from + 4, head: range.from + 4 + selected.length },
  });
}

function linePrefix(state: EditorState, command: EditorCommand) {
  const range = state.selection.main;
  const first = state.doc.lineAt(range.from);
  const last = state.doc.lineAt(range.to);
  const lines = Array.from({ length: last.number - first.number + 1 }, (_, index) => state.doc.line(first.number + index));
  const prefixFor = (index: number) => {
    if (command === 'heading') return '## ';
    if (command === 'bulletList') return '- ';
    if (command === 'orderedList') return `${index + 1}. `;
    if (command === 'taskList') return '- [ ] ';
    if (command === 'quote') return '> ';
    throw new Error('不支持的行格式。');
  };
  const patternFor = () => {
    if (command === 'heading') return /^#{1,6}\s+/;
    if (command === 'bulletList') return /^[-*+]\s+/;
    if (command === 'orderedList') return /^\d+\.\s+/;
    if (command === 'taskList') return /^[-*+]\s+\[[ xX]\]\s+/;
    if (command === 'quote') return /^>\s?/;
    throw new Error('不支持的行格式。');
  };
  const pattern = patternFor();
  const allActive = lines.every((line) => pattern.test(line.text));
  const changes: ChangeSpec[] = lines.map((line, index) => {
    if (allActive) {
      const match = pattern.exec(line.text);
      return { from: line.from, to: line.from + (match?.[0].length ?? 0), insert: '' };
    }
    const existing = pattern.exec(line.text);
    if (existing) return { from: line.from, to: line.from + existing[0].length, insert: prefixFor(index) };
    return { from: line.from, to: line.from, insert: prefixFor(index) };
  });
  return changes;
}

export function runEditorCommand(view: EditorView, command: EditorCommand, useWikiLinks = true) {
  const marker = wrappers[command];
  if (marker) toggleInline(view, marker);
  else if (command === 'link') toggleLink(view, useWikiLinks);
  else if (command === 'codeBlock') toggleCodeBlock(view);
  else view.dispatch({ changes: linePrefix(view.state, command) });
  view.focus();
}
