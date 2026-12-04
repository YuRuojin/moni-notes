import { StateEffect, StateField, type EditorState, type Extension, type Range } from '@codemirror/state';
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  type DecorationSet,
  type PluginValue,
  type ViewUpdate,
} from '@codemirror/view';
import { syntaxTree } from '@codemirror/language';
import { markdownSyntaxExtensions } from './syntax';
import { Check, Image as ImageIcon } from 'lucide-react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { SyntaxNode, SyntaxNodeRef } from '@lezer/common';

export { markdownSyntaxExtensions };

interface CellData {
  from: number;
  to: number;
  text: string;
}

class TableWidget extends WidgetType {
  constructor(readonly rows: CellData[][], readonly source: string) {
    super();
  }

  eq(other: TableWidget) {
    return this.source === other.source;
  }

  toDOM(view: EditorView) {
    const wrapper = document.createElement('div');
    wrapper.className = 'cm-md-table-wrapper';
    const table = document.createElement('table');
    table.className = 'cm-md-table';
    const body = document.createElement('tbody');
    this.rows.forEach((row, rowIndex) => {
      const rowElement = document.createElement('tr');
      row.forEach((cellData) => {
        const cell = document.createElement(rowIndex === 0 ? 'th' : 'td');
        cell.contentEditable = 'true';
        cell.spellcheck = false;
        cell.textContent = cellData.text;
        cell.addEventListener('keydown', (event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            cell.blur();
          }
          if (event.key === 'Escape') {
            cell.textContent = cellData.text;
            cell.blur();
          }
        });
        cell.addEventListener('blur', () => {
          const nextValue = (cell.textContent ?? '').replace(/\r?\n/g, ' ').replaceAll('|', '\\|');
          if (nextValue !== cellData.text && view.dom.isConnected) {
            view.dispatch({ changes: { from: cellData.from, to: cellData.to, insert: nextValue } });
          }
        });
        rowElement.append(cell);
      });
      body.append(rowElement);
    });
    table.append(body);
    wrapper.append(table);
    return wrapper;
  }

  override ignoreEvent() {
    return true;
  }
}

class TaskWidget extends WidgetType {
  constructor(readonly from: number, readonly to: number, readonly checked: boolean) {
    super();
  }

  eq(other: TaskWidget) {
    return this.checked === other.checked;
  }

  toDOM(view: EditorView) {
    const checkbox = document.createElement('span');
    checkbox.className = `cm-md-task${this.checked ? ' is-checked' : ''}`;
    checkbox.setAttribute('role', 'checkbox');
    checkbox.setAttribute('aria-checked', String(this.checked));
    checkbox.setAttribute('aria-label', this.checked ? '标记为未完成' : '标记为已完成');
    checkbox.tabIndex = 0;
    if (this.checked) checkbox.innerHTML = renderToStaticMarkup(createElement(Check, { size: 13, strokeWidth: 3 }));
    const toggle = () => {
      view.dispatch({ changes: { from: this.from, to: this.to, insert: this.checked ? '[ ]' : '[x]' } });
    };
    checkbox.addEventListener('click', (event) => {
      event.preventDefault();
      toggle();
    });
    checkbox.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        toggle();
      }
    });
    return checkbox;
  }

  override ignoreEvent() {
    return false;
  }
}

class ImageWidget extends WidgetType {
  constructor(readonly source: string, readonly alt: string) {
    super();
  }

  eq(other: ImageWidget) {
    return this.source === other.source && this.alt === other.alt;
  }

  toDOM() {
    const figure = document.createElement('span');
    figure.className = 'cm-md-image';
    if (/^(https?:\/\/|data:image\/|blob:)/.test(this.source)) {
      const image = document.createElement('img');
      image.src = this.source;
      image.alt = this.alt;
      image.loading = 'lazy';
      figure.append(image);
    } else {
      const placeholder = document.createElement('span');
      placeholder.className = 'cm-md-image-placeholder';
      placeholder.innerHTML = renderToStaticMarkup(createElement(ImageIcon, { size: 18 }));
      placeholder.append(document.createTextNode(this.alt || this.source));
      figure.append(placeholder);
    }
    return figure;
  }
}

class RuleWidget extends WidgetType {
  toDOM() {
    const rule = document.createElement('div');
    rule.className = 'cm-md-rule';
    return rule;
  }
}

const mark = Decoration.mark;
const hide = Decoration.replace({});

function isActive(state: EditorState, node: SyntaxNodeRef) {
  const selection = state.selection.main;
  return selection.from <= node.to && selection.to >= node.from;
}

interface DecorationCollector {
  add: (from: number, to: number, decoration: Decoration) => void;
}

function addLineDecorations(builder: DecorationCollector, state: EditorState, from: number, to: number, className: string) {
  const firstLine = state.doc.lineAt(from);
  const lastLine = state.doc.lineAt(Math.max(from, to));
  for (let number = firstLine.number; number <= lastLine.number; number += 1) {
    const line = state.doc.line(number);
    builder.add(line.from, line.from, Decoration.line({ class: className }));
  }
}

function tableRows(node: SyntaxNode, state: EditorState) {
  return node.getChildren('TableRow').map((row) => row.getChildren('TableCell').map((cell) => ({
    from: cell.from,
    to: cell.to,
    text: state.sliceDoc(cell.from, cell.to),
  })));
}

function frontmatterRange(state: EditorState) {
  if (state.doc.line(1).text.trim() !== '---') return null;
  for (let number = 2; number <= state.doc.lines; number += 1) {
    const line = state.doc.line(number);
    if (line.text.trim() === '---') return { from: 0, to: line.to };
  }
  return null;
}

function buildDecorations(state: EditorState, visibleRanges: readonly { from: number; to: number }[]) {
  const ranges: Range<Decoration>[] = [];
  const builder: DecorationCollector = {
    add(from, to, decoration) {
      ranges.push({ from, to, value: decoration });
    },
  };
  const frontmatter = frontmatterRange(state);
  if (frontmatter) addLineDecorations(builder, state, frontmatter.from, frontmatter.to, 'cm-md-frontmatter');
  for (const range of visibleRanges) {
    syntaxTree(state).iterate({
      from: range.from,
      to: range.to,
      enter(node) {
        if (frontmatter && node.name !== 'Document' && node.from >= frontmatter.from && node.to <= frontmatter.to) {
          return false;
        }
        if (node.name === 'Table') {
          if (!isActive(state, node)) {
            const rows = tableRows(node.node, state);
            const source = state.sliceDoc(node.from, node.to);
            builder.add(node.from, node.to, Decoration.replace({ widget: new TableWidget(rows, source), block: true }));
          }
          return false;
        }
        if (node.name === 'TaskMarker') {
          const checked = /x/i.test(state.sliceDoc(node.from, node.to));
          builder.add(node.from, node.to, Decoration.replace({ widget: new TaskWidget(node.from, node.to, checked) }));
          return false;
        }
        if (node.name === 'HorizontalRule') {
          if (!isActive(state, node)) {
            builder.add(node.from, node.to, Decoration.replace({ widget: new RuleWidget(), block: true }));
          }
          return false;
        }
        if (/^ATXHeading[1-6]$/.test(node.name)) {
          builder.add(node.from, node.to, mark({ class: `cm-md-heading cm-md-${node.name.toLowerCase()}` }));
          return true;
        }
        if (node.name === 'HeaderMark') {
          const parent = node.node.parent;
          if (parent && !isActive(state, parent)) builder.add(node.from, node.to, hide);
          return false;
        }
        const inlineStyles: Record<string, string> = {
          StrongEmphasis: 'cm-md-strong',
          Emphasis: 'cm-md-emphasis',
          Strikethrough: 'cm-md-strikethrough',
          Highlight: 'cm-md-highlight',
          InlineCode: 'cm-md-inline-code',
        };
        const inlineClass = inlineStyles[node.name];
        if (inlineClass) builder.add(node.from, node.to, mark({ class: inlineClass }));
        if (/^(EmphasisMark|StrikethroughMark|HighlightMark)$/.test(node.name)) {
          const parent = node.node.parent;
          if (parent && !isActive(state, parent)) builder.add(node.from, node.to, hide);
          return false;
        }
        if (node.name === 'CodeMark' && node.node.parent?.name === 'InlineCode') {
          if (!isActive(state, node.node.parent)) builder.add(node.from, node.to, hide);
          return false;
        }
        if (node.name === 'FencedCode' || node.name === 'CodeBlock') {
          addLineDecorations(builder, state, node.from, node.to, 'cm-md-code-line');
          return true;
        }
        if (node.name === 'CodeText') {
          builder.add(node.from, node.to, mark({ class: 'cm-md-code-text' }));
          return true;
        }
        if ((node.name === 'CodeMark' || node.name === 'CodeInfo') && node.node.parent?.name === 'FencedCode') {
          if (!isActive(state, node.node.parent)) builder.add(node.from, node.to, hide);
          return false;
        }
        if (node.name === 'Link') {
          const urlNode = node.node.getChild('URL');
          const url = urlNode ? state.sliceDoc(urlNode.from, urlNode.to) : '';
          builder.add(node.from, node.to, mark({ class: 'cm-md-link', attributes: { 'data-url': url } }));
          return true;
        }
        if (node.name === 'WikiLink') {
          const source = state.sliceDoc(node.from, node.to);
          const inner = source.slice(2, -2);
          const target = inner.split('|')[0].split('#')[0].trim();
          builder.add(node.from, node.to, mark({
            class: 'cm-md-wikilink',
            attributes: { 'data-wiki-target': target, role: 'link', tabindex: '0' },
          }));
          return true;
        }
        if (node.name === 'WikiLinkMark') {
          const parent = node.node.parent;
          if (parent && !isActive(state, parent)) builder.add(node.from, node.to, hide);
          return false;
        }
        if (node.name === 'Image') {
          if (!isActive(state, node)) {
            const urlNode = node.node.getChild('URL');
            const alt = node.node.getChild('LinkLabel');
            const source = urlNode ? state.sliceDoc(urlNode.from, urlNode.to) : '';
            builder.add(node.from, node.to, Decoration.replace({
              widget: new ImageWidget(source, alt ? state.sliceDoc(alt.from, alt.to) : ''),
            }));
          }
          return false;
        }
        if (node.name === 'LinkMark' || node.name === 'URL' || node.name === 'LinkTitle') {
          const parent = node.node.parent;
          if (parent && (parent.name === 'Link' || parent.name === 'Image') && !isActive(state, parent)) {
            builder.add(node.from, node.to, hide);
          }
          return false;
        }
        if (node.name === 'Blockquote') {
          const firstLine = state.doc.lineAt(node.from).text;
          const callout = /^>\s*\[!(NOTE|TIP|WARNING|IMPORTANT|CAUTION)\]/i.exec(firstLine)?.[1].toLowerCase();
          addLineDecorations(builder, state, node.from, node.to, `cm-md-quote${callout ? ` cm-md-callout-${callout}` : ''}`);
          return true;
        }
        if (node.name === 'QuoteMark') {
          const parent = node.node.parent;
          if (parent && !isActive(state, parent)) builder.add(node.from, node.to, hide);
          return false;
        }
        return true;
      },
    });
  }
  return Decoration.set(ranges, true);
}

export function livePreview(onWikiLink: (target: string) => void): Extension {
  const setDecorations = StateEffect.define<DecorationSet>();
  const decorationField = StateField.define<DecorationSet>({
    create: () => Decoration.none,
    update(decorations, transaction) {
      for (const effect of transaction.effects) {
        if (effect.is(setDecorations)) return effect.value;
      }
      return transaction.docChanged ? decorations.map(transaction.changes) : decorations;
    },
    provide: (field) => EditorView.decorations.from(field),
  });
  const scheduleDecorations = (view: EditorView) => {
    queueMicrotask(() => {
      if (!view.dom.isConnected) return;
      view.dispatch({ effects: setDecorations.of(buildDecorations(view.state, view.visibleRanges)) });
    });
  };
  const plugin = ViewPlugin.fromClass(class implements PluginValue {
    constructor(view: EditorView) {
      scheduleDecorations(view);
    }

    update(update: ViewUpdate) {
      if (update.docChanged || update.selectionSet || update.viewportChanged || syntaxTree(update.state) !== syntaxTree(update.startState)) {
        scheduleDecorations(update.view);
      }
    }
  });

  const handlers = EditorView.domEventHandlers({
    click(event) {
      const element = event.target instanceof HTMLElement ? event.target : null;
      const wikiLink = element?.closest<HTMLElement>('.cm-md-wikilink');
      if (wikiLink?.dataset.wikiTarget) {
        event.preventDefault();
        onWikiLink(wikiLink.dataset.wikiTarget);
        return true;
      }
      const link = element?.closest<HTMLElement>('.cm-md-link');
      if (link?.dataset.url && /^https?:\/\//.test(link.dataset.url)) {
        event.preventDefault();
        window.open(link.dataset.url, '_blank', 'noopener,noreferrer');
        return true;
      }
      return false;
    },
    keydown(event) {
      if (event.key !== 'Enter') return false;
      const element = event.target instanceof HTMLElement ? event.target : null;
      const wikiLink = element?.closest<HTMLElement>('.cm-md-wikilink');
      if (!wikiLink?.dataset.wikiTarget) return false;
      event.preventDefault();
      onWikiLink(wikiLink.dataset.wikiTarget);
      return true;
    },
  });
  return [decorationField, plugin, handlers];
}
