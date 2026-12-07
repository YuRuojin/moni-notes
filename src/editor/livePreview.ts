import { StateEffect, StateField, Text, type EditorState, type Extension, type Range } from '@codemirror/state';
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
import type { SyntaxNodeRef } from '@lezer/common';
import type { Html, Root, RootContent } from 'mdast';
import emojilib from 'emojilib';
import { analyzeMarkdown, plainText, range as nodeRange, visit, type MarkdownDocumentAnalysis } from './markdownAst';
import {
  CalloutWidget,
  EmojiWidget,
  FootnoteDefinitionWidget,
  FootnoteReferenceWidget,
  HtmlBlockWidget,
  ImageWidget,
  LineBreakWidget,
  ListMarkerWidget,
  MathWidget,
  MermaidWidget,
  RuleWidget,
  TableWidget,
  TaskWidget,
  TocWidget,
  mathReady,
  type EditorContext,
} from './markdownWidgets';

export { markdownSyntaxExtensions };

interface SourceRange {
  from: number;
  to: number;
}

interface DecorationCollector {
  add: (from: number, to: number, decoration: Decoration) => void;
}

const mark = Decoration.mark;
const hide = Decoration.replace({});
const toggleCallout = StateEffect.define<{ from: number; collapsed: boolean }>();
const analysisCache = new WeakMap<Text, MarkdownDocumentAnalysis>();
const emojiByName = new Map<string, string>();
Object.entries(emojilib).forEach(([emoji, names]) => names.forEach((name) => emojiByName.set(name, emoji)));
emojiByName.set('smile', '😄');
emojiByName.set('sweat', '😅');
emojiByName.set('cat', '🐱');
emojiByName.set('woman_cartwheeling', '🤸‍♀️');

function isActive(state: EditorState, node: SourceRange) {
  const selection = state.selection.main;
  return selection.from <= node.to && selection.to >= node.from;
}

function intersects(range: SourceRange, visibleRanges: readonly SourceRange[]) {
  return visibleRanges.some((visible) => range.from <= visible.to && range.to >= visible.from);
}

function contains(container: SourceRange, range: SourceRange) {
  return container.from <= range.from && container.to >= range.to;
}

function containedIn(range: SourceRange, containers: readonly SourceRange[]) {
  return containers.some((container) => contains(container, range));
}

function addLineDecorations(builder: DecorationCollector, state: EditorState, from: number, to: number, className: string) {
  const firstLine = state.doc.lineAt(from);
  const lastLine = state.doc.lineAt(Math.max(from, to));
  for (let number = firstLine.number; number <= lastLine.number; number += 1) {
    const line = state.doc.line(number);
    builder.add(line.from, line.from, Decoration.line({ class: className }));
  }
}

function frontmatterRange(state: EditorState) {
  if (state.doc.line(1).text.trim() !== '---') return null;
  for (let number = 2; number <= state.doc.lines; number += 1) {
    const line = state.doc.line(number);
    if (line.text.trim() === '---') return { from: 0, to: line.to };
  }
  return null;
}

function linkAttributes(source: string, url: string, context: EditorContext, title = '') {
  return {
    'data-url': url,
    'data-menu-context': 'editor-link',
    'data-link-target': url,
    'data-link-kind': 'external',
    'data-markdown': source,
    'data-vault-id': context.vaultId,
    'data-note-id': context.noteId,
    title,
  };
}

function addReplacement(
  builder: DecorationCollector,
  state: EditorState,
  visibleRanges: readonly SourceRange[],
  excludedRanges: SourceRange[],
  range: SourceRange,
  widget: WidgetType,
  block = false,
) {
  excludedRanges.push(range);
  if (!intersects(range, visibleRanges) || isActive(state, range)) return;
  builder.add(range.from, range.to, Decoration.replace({ widget, block }));
}

function addAstDecorations(
  builder: DecorationCollector,
  state: EditorState,
  visibleRanges: readonly SourceRange[],
  analysis: MarkdownDocumentAnalysis,
  context: EditorContext,
) {
  const excludedRanges: SourceRange[] = [];
  visit(analysis.root, (node) => {
    const range = nodeRange(node);
    if (node.type === 'inlineMath' || node.type === 'math') {
      addReplacement(builder, state, visibleRanges, excludedRanges, range, new MathWidget(node.value, node.type === 'math', range.from, range.to), node.type === 'math');
      return;
    }
    if (node.type === 'table') {
      const rows = node.children.map((row) => row.children.map((cell) => {
        const outerRange = nodeRange(cell);
        const first = cell.children[0];
        const last = cell.children[cell.children.length - 1];
        const cellRange = first && last ? { from: nodeRange(first).from, to: nodeRange(last).to } : outerRange;
        return { ...cellRange, text: state.sliceDoc(cellRange.from, cellRange.to) };
      }));
      const alignments = (node.align ?? []).map((alignment) => alignment ?? 'left');
      addReplacement(builder, state, visibleRanges, excludedRanges, range, new TableWidget(rows, state.sliceDoc(range.from, range.to), alignments), true);
      return;
    }
    if (node.type === 'code' && node.lang?.toLowerCase() === 'mermaid') {
      addReplacement(builder, state, visibleRanges, excludedRanges, range, new MermaidWidget(node.value), true);
      return;
    }
    if (node.type === 'footnoteReference') {
      const references = analysis.footnotes.get(node.identifier) ?? [];
      const definition = analysis.footnoteDefinitions.get(node.identifier);
      if (!definition) throw new Error(`脚注 ${node.label} 缺少定义。`);
      addReplacement(builder, state, visibleRanges, excludedRanges, range, new FootnoteReferenceWidget(
        node.label ?? node.identifier,
        references.indexOf(node) + 1,
        nodeRange(definition).from,
      ));
      return;
    }
    if (node.type === 'footnoteDefinition') {
      const reference = analysis.footnotes.get(node.identifier)?.[0];
      const definitionRange = nodeRange(node);
      addReplacement(builder, state, visibleRanges, excludedRanges, definitionRange, new FootnoteDefinitionWidget(
        Array.from(analysis.footnoteDefinitions.keys()).indexOf(node.identifier) + 1,
        plainText(node),
        reference ? nodeRange(reference).from : null,
      ), true);
      return;
    }
    if (node.type === 'definition') {
      excludedRanges.push(range);
      if (intersects(range, visibleRanges) && !isActive(state, range)) {
        builder.add(range.from, range.to, Decoration.replace({ block: true }));
      }
      return;
    }
    if (node.type === 'linkReference') {
      const definition = analysis.definitions.get(node.identifier);
      if (!definition) return;
      excludedRanges.push(range);
      if (!intersects(range, visibleRanges) || isActive(state, range)) return;
      const first = node.children[0];
      const last = node.children[node.children.length - 1];
      builder.add(range.from, range.to, mark({
        class: 'cm-md-link',
        attributes: linkAttributes(state.sliceDoc(range.from, range.to), definition.url, context, definition.title ?? ''),
      }));
      builder.add(range.from, nodeRange(first).from, hide);
      builder.add(nodeRange(last).to, range.to, hide);
      return;
    }
    if (node.type === 'imageReference') {
      const definition = analysis.definitions.get(node.identifier);
      if (!definition) return;
      addReplacement(builder, state, visibleRanges, excludedRanges, range, new ImageWidget(definition.url, node.alt ?? '', context, '', definition.title ?? ''));
      return;
    }
    if (node.type === 'paragraph' && /^\[toc\]$/i.test(plainText(node).trim())) {
      addReplacement(builder, state, visibleRanges, excludedRanges, range, new TocWidget(analysis.headings, state.sliceDoc(range.from, range.to)), true);
      return;
    }
    if (node.type === 'html' && /^\s*<(audio|video|iframe)\b/i.test(node.value) && /<\/(audio|video|iframe)>\s*$/i.test(node.value)) {
      addReplacement(builder, state, visibleRanges, excludedRanges, range, new HtmlBlockWidget(node.value), true);
      return;
    }
    if (node.type === 'html' && /^<!--/.test(node.value)) {
      excludedRanges.push(range);
      if (intersects(range, visibleRanges) && !isActive(state, range)) builder.add(range.from, range.to, hide);
    }
  });
  addHtmlInlineDecorations(builder, state, visibleRanges, analysis.root);
  return excludedRanges;
}

interface HtmlTagDetails {
  name: string;
  color: string | null;
}

function htmlOpeningTag(node: Html): HtmlTagDetails | null {
  const document = new DOMParser().parseFromString(node.value, 'text/html');
  const element = document.body.firstElementChild;
  if (!element || document.body.textContent) return null;
  const color = element.getAttribute('color');
  return {
    name: element.tagName.toLowerCase(),
    color: color && CSS.supports('color', color) ? color : null,
  };
}

function htmlClosingTag(node: Html) {
  return /^<\/\s*([a-z][a-z0-9-]*)\s*>$/i.exec(node.value)?.[1].toLowerCase() ?? null;
}

function addHtmlInlineDecorations(
  builder: DecorationCollector,
  state: EditorState,
  visibleRanges: readonly SourceRange[],
  root: Root,
) {
  const supported = new Set(['u', 'kbd', 'big', 'small', 'font', 'sub', 'sup']);
  function processChildren(node: Root | RootContent) {
    if (!('children' in node)) return;
    const children = node.children;
    children.forEach((child, index) => {
      if (child.type === 'html') {
        const range = nodeRange(child);
        if (/^<br\s*\/?\s*>$/i.test(child.value)) {
          if (intersects(range, visibleRanges) && !isActive(state, range)) {
            builder.add(range.from, range.to, Decoration.replace({ widget: new LineBreakWidget() }));
          }
        } else {
          const opening = htmlOpeningTag(child);
          if (opening && ['audio', 'video', 'iframe'].includes(opening.name)) {
            for (let end = index + 1; end < children.length; end += 1) {
              const closingNode = children[end];
              if (closingNode.type !== 'html' || htmlClosingTag(closingNode) !== opening.name) continue;
              const closingRange = nodeRange(closingNode);
              const pair = { from: range.from, to: closingRange.to };
              const standalone = state.doc.lineAt(pair.from).from === pair.from && state.doc.lineAt(pair.to).to === pair.to;
              if (intersects(pair, visibleRanges) && !isActive(state, pair)) {
                builder.add(pair.from, pair.to, Decoration.replace({
                  widget: new HtmlBlockWidget(state.sliceDoc(pair.from, pair.to)),
                  block: standalone,
                }));
              }
              break;
            }
          } else if (opening && supported.has(opening.name)) {
            for (let end = index + 1; end < children.length; end += 1) {
              const closingNode = children[end];
              if (closingNode.type !== 'html' || htmlClosingTag(closingNode) !== opening.name) continue;
              const closingRange = nodeRange(closingNode);
              const pair = { from: range.from, to: closingRange.to };
              if (intersects(pair, visibleRanges)) {
                const attributes = opening.color ? { style: `color: ${opening.color}` } : undefined;
                builder.add(range.to, closingRange.from, mark({ class: `cm-md-html-${opening.name}`, attributes }));
                if (!isActive(state, pair)) {
                  builder.add(range.from, range.to, hide);
                  builder.add(closingRange.from, closingRange.to, hide);
                }
              }
              break;
            }
          }
        }
      }
      processChildren(child);
    });
  }
  processChildren(root);
}

function listMarker(state: EditorState, node: SyntaxNodeRef) {
  const item = node.node.parent;
  const list = item?.parent;
  if (!item || !list || (list.name !== 'BulletList' && list.name !== 'OrderedList')) return null;
  const items = list.getChildren('ListItem');
  const itemIndex = items.findIndex((candidate) => candidate.from === item.from && candidate.to === item.to);
  if (list.name === 'OrderedList') {
    const firstMark = items[0]?.getChild('ListMark');
    const start = firstMark ? Number.parseInt(state.sliceDoc(firstMark.from, firstMark.to), 10) : 1;
    return { marker: `${start + itemIndex}.`, ordered: true };
  }
  let depth = 0;
  let parent = list.parent;
  while (parent) {
    if (parent.name === 'BulletList') depth += 1;
    parent = parent.parent;
  }
  return { marker: ['•', '◦', '▪'][depth % 3], ordered: false };
}

interface CalloutDetails {
  type: string;
  fold: '+' | '-' | null;
  title: string;
}

function calloutDetails(state: EditorState, node: SyntaxNodeRef): CalloutDetails | null {
  const firstLine = state.doc.lineAt(node.from).text;
  const match = /^>\s*\[!([a-z]+)\]([+-])?\s*(.*)$/i.exec(firstLine);
  if (!match) return null;
  return { type: match[1].toLowerCase(), fold: (match[2] as '+' | '-' | undefined) ?? null, title: match[3] };
}

function documentAnalysis(doc: Text) {
  const cached = analysisCache.get(doc);
  if (cached) return cached;
  const analysis = analyzeMarkdown(doc.toString());
  analysisCache.set(doc, analysis);
  return analysis;
}

function buildDecorations(
  state: EditorState,
  visibleRanges: readonly SourceRange[],
  context: EditorContext,
  collapsedCallouts: ReadonlyMap<number, boolean>,
  onToggleCallout: (from: number, collapsed: boolean) => void,
) {
  const ranges: Range<Decoration>[] = [];
  const builder: DecorationCollector = {
    add(from, to, decoration) {
      ranges.push({ from, to, value: decoration });
    },
  };
  const analysis = documentAnalysis(state.doc);
  const excludedRanges = addAstDecorations(builder, state, visibleRanges, analysis, context);
  const calloutTitleRanges: SourceRange[] = [];
  const frontmatter = frontmatterRange(state);
  if (frontmatter) addLineDecorations(builder, state, frontmatter.from, frontmatter.to, 'cm-md-frontmatter');
  for (const range of visibleRanges) {
    syntaxTree(state).iterate({
      from: range.from,
      to: range.to,
      enter(node) {
        if (node.name !== 'Document' && (containedIn(node, excludedRanges) || containedIn(node, calloutTitleRanges))) return false;
        if (frontmatter && node.name !== 'Document' && contains(frontmatter, node)) return false;
        if (node.name === 'ListMark') {
          const marker = listMarker(state, node);
          if (marker) builder.add(node.from, node.to, Decoration.replace({ widget: new ListMarkerWidget(marker.marker, marker.ordered) }));
          return false;
        }
        if (node.name === 'ListItem') {
          const task = node.node.getChild('TaskMarker');
          if (task && /x/i.test(state.sliceDoc(task.from, task.to))) {
            addLineDecorations(builder, state, node.from, state.doc.lineAt(node.from).to, 'cm-md-task-complete-line');
          }
          return true;
        }
        if (node.name === 'TaskMarker') {
          const checked = /x/i.test(state.sliceDoc(node.from, node.to));
          builder.add(node.from, node.to, Decoration.replace({ widget: new TaskWidget(node.from, node.to, checked) }));
          return false;
        }
        if (node.name === 'HorizontalRule') {
          if (!isActive(state, node)) builder.add(node.from, node.to, Decoration.replace({ widget: new RuleWidget(), block: true }));
          return false;
        }
        if (/^ATXHeading[1-6]$/.test(node.name)) {
          builder.add(node.from, node.to, mark({ class: `cm-md-heading cm-md-${node.name.toLowerCase()}` }));
          return true;
        }
        if (node.name === 'HeaderMark') {
          const parent = node.node.parent;
          if (parent && !isActive(state, parent)) {
            const to = state.sliceDoc(node.to, node.to + 1) === ' ' ? node.to + 1 : node.to;
            builder.add(node.from, to, hide);
          }
          return false;
        }
        const inlineStyles: Record<string, string> = {
          StrongEmphasis: 'cm-md-strong',
          Emphasis: 'cm-md-emphasis',
          Strikethrough: 'cm-md-strikethrough',
          Highlight: 'cm-md-highlight',
          Superscript: 'cm-md-superscript',
          Subscript: 'cm-md-subscript',
          InlineCode: 'cm-md-inline-code',
          Tag: 'cm-md-tag',
        };
        const inlineClass = inlineStyles[node.name];
        if (inlineClass) builder.add(node.from, node.to, mark({ class: inlineClass }));
        if (/^(EmphasisMark|StrikethroughMark|HighlightMark|SuperscriptMark|SubscriptMark)$/.test(node.name)) {
          const parent = node.node.parent;
          if (parent && !isActive(state, parent)) builder.add(node.from, node.to, hide);
          return false;
        }
        if (node.name === 'Emoji') {
          const source = state.sliceDoc(node.from, node.to);
          const emoji = emojiByName.get(source.slice(1, -1));
          if (emoji && !isActive(state, node)) builder.add(node.from, node.to, Decoration.replace({ widget: new EmojiWidget(source, emoji) }));
          return false;
        }
        if (node.name === 'ObsidianComment' || node.name === 'Comment' || node.name === 'CommentBlock') {
          if (!isActive(state, node)) builder.add(node.from, node.to, hide);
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
        if (node.name === 'CodeInfo' && node.node.parent?.name === 'FencedCode') {
          builder.add(node.from, node.to, mark({ class: 'cm-md-code-info' }));
          return false;
        }
        if (node.name === 'CodeMark' && node.node.parent?.name === 'FencedCode') {
          if (!isActive(state, node.node.parent)) builder.add(node.from, node.to, hide);
          return false;
        }
        if (node.name === 'Link') {
          const urlNode = node.node.getChild('URL');
          const url = urlNode ? state.sliceDoc(urlNode.from, urlNode.to) : '';
          const source = state.sliceDoc(node.from, node.to);
          const titleNode = node.node.getChild('LinkTitle');
          const title = titleNode ? state.sliceDoc(titleNode.from + 1, titleNode.to - 1) : '';
          builder.add(node.from, node.to, mark({ class: 'cm-md-link', attributes: linkAttributes(source, url, context, title) }));
          return true;
        }
        if (node.name === 'WikiLink') {
          const source = state.sliceDoc(node.from, node.to);
          const inner = source.slice(2, -2);
          const separator = inner.indexOf('|');
          const alias = separator >= 0 ? inner.slice(separator + 1) : '';
          const target = (separator >= 0 ? inner.slice(0, separator) : inner).split('#')[0].trim();
          const embedded = node.from > 0 && state.sliceDoc(node.from - 1, node.from) === '!';
          if (embedded && !isActive(state, { from: node.from - 1, to: node.to })) {
            const size = /^\d+(?:x\d+)?$/.test(alias) ? alias : '';
            builder.add(node.from - 1, node.to, Decoration.replace({
              widget: new ImageWidget(target, size ? target : alias || target, context, size),
            }));
            return false;
          }
          builder.add(node.from, node.to, mark({
            class: 'cm-md-wikilink',
            attributes: {
              'data-wiki-target': target,
              'data-menu-context': 'editor-link',
              'data-link-target': target,
              'data-link-kind': 'wiki',
              'data-markdown': source,
              'data-vault-id': context.vaultId,
              'data-note-id': context.noteId,
              role: 'link',
              tabindex: '0',
              title: target,
            },
          }));
          if (separator >= 0 && !isActive(state, node)) {
            builder.add(node.from + 2, node.from + 2 + separator + 1, hide);
          }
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
            const label = alt ? state.sliceDoc(alt.from, alt.to) : '';
            const separator = label.lastIndexOf('|');
            const size = separator >= 0 ? label.slice(separator + 1) : '';
            const titleNode = node.node.getChild('LinkTitle');
            const title = titleNode ? state.sliceDoc(titleNode.from + 1, titleNode.to - 1) : '';
            builder.add(node.from, node.to, Decoration.replace({
              widget: new ImageWidget(source, separator >= 0 ? label.slice(0, separator) : label, context, /^\d+(?:x\d+)?$/.test(size) ? size : '', title),
            }));
          }
          return false;
        }
        if (node.name === 'LinkMark' || node.name === 'URL' || node.name === 'LinkTitle' || node.name === 'LinkLabel') {
          const parent = node.node.parent;
          if (parent && (parent.name === 'Link' || parent.name === 'Image') && !isActive(state, parent)) {
            builder.add(node.from, node.to, hide);
          }
          return false;
        }
        if (node.name === 'Blockquote') {
          const callout = calloutDetails(state, node);
          addLineDecorations(builder, state, node.from, node.to, `cm-md-quote${callout ? ` cm-md-callout cm-md-callout-${callout.type}` : ''}`);
          if (callout && !isActive(state, node)) {
            const calloutFrom = node.from;
            const firstLine = state.doc.lineAt(calloutFrom);
            const titleRange = { from: calloutFrom, to: firstLine.to };
            const collapsed = collapsedCallouts.get(calloutFrom) ?? callout.fold === '-';
            calloutTitleRanges.push(titleRange);
            builder.add(titleRange.from, titleRange.to, Decoration.replace({
              widget: new CalloutWidget(callout.type, callout.title, callout.fold !== null, collapsed, firstLine.text, () => onToggleCallout(calloutFrom, !collapsed)),
            }));
            if (collapsed && node.to > firstLine.to) {
              builder.add(firstLine.to, node.to, Decoration.replace({ block: true }));
              return false;
            }
          }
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

export function livePreview(onWikiLink: (target: string) => void, context: EditorContext): Extension {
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
  const collapsedField = StateField.define<Map<number, boolean>>({
    create: () => new Map(),
    update(collapsed, transaction) {
      let next = collapsed;
      if (transaction.docChanged) {
        next = new Map();
        collapsed.forEach((value, position) => next.set(transaction.changes.mapPos(position, 1), value));
      }
      for (const effect of transaction.effects) {
        if (effect.is(toggleCallout)) {
          if (next === collapsed) next = new Map(collapsed);
          next.set(effect.value.from, effect.value.collapsed);
        }
      }
      return next;
    },
  });
  const rebuildDecorations = (view: EditorView) => {
    const collapsed = view.state.field(collapsedField);
    const decorations = buildDecorations(view.state, view.visibleRanges, context, collapsed, (from, isCollapsed) => {
      view.dispatch({ effects: toggleCallout.of({ from, collapsed: isCollapsed }) });
    });
    view.dispatch({ effects: setDecorations.of(decorations) });
  };
  // 连续输入期间推迟装饰重建：整篇文档的分析可能很慢，输入事件本身保持即时
  const plugin = ViewPlugin.fromClass(class implements PluginValue {
    private timer: number | null = null;

    constructor(view: EditorView) {
      this.schedule(view, 0);
    }

    update(update: ViewUpdate) {
      if (update.docChanged || update.selectionSet || update.viewportChanged || update.transactions.some((transaction) => transaction.effects.some((effect) => effect.is(toggleCallout) || effect.is(mathReady))) || syntaxTree(update.state) !== syntaxTree(update.startState)) {
        this.schedule(update.view, 120);
      }
    }

    destroy() {
      if (this.timer !== null) window.clearTimeout(this.timer);
    }

    private schedule(view: EditorView, delay: number) {
      if (this.timer !== null) window.clearTimeout(this.timer);
      this.timer = window.setTimeout(() => {
        this.timer = null;
        if (view.dom.isConnected) rebuildDecorations(view);
      }, delay);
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
  return [decorationField, collapsedField, plugin, handlers];
}
