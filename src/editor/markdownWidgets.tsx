import { StateEffect } from '@codemirror/state';
import { EditorView, WidgetType } from '@codemirror/view';
// 部件直接创建 SVG 元素，不经过 React 的服务端渲染器
import { Check, ChevronDown, ChevronRight, CircleCheck, CircleHelp, CircleX, createElement as createIcon, Image, Info, Lightbulb, List, Quote, TriangleAlert } from 'lucide';
import DOMPurify from 'dompurify';
import { micromark } from 'micromark';
import { gfm, gfmHtml } from 'micromark-extension-gfm';

function iconSvg(node: typeof Check, size: number, className: string, strokeWidth = 2) {
  return createIcon(node, { width: size, height: size, class: className, 'stroke-width': strokeWidth, 'aria-hidden': 'true' });
}

type Katex = typeof import('katex').default;

let katexModule: Katex | null = null;
let katexLoading: Promise<Katex> | null = null;

/** KaTeX 在文档第一次出现公式时才加载；加载完成后通知编辑器重新生成公式部件。 */
export const mathReady = StateEffect.define<null>();

function loadKatex(): Promise<Katex> {
  if (katexModule) return Promise.resolve(katexModule);
  katexLoading ??= import('./katexLoader')
    .then((module) => {
      katexModule = module.default;
      return katexModule;
    })
    .catch((error: unknown) => {
      katexLoading = null;
      throw error;
    });
  return katexLoading;
}

export interface EditorContext {
  vaultId: string;
  noteId: string;
}

export interface CellData {
  from: number;
  to: number;
  text: string;
}

export class TableWidget extends WidgetType {
  constructor(readonly rows: CellData[][], readonly source: string, readonly alignments: string[]) {
    super();
  }

  eq(other: TableWidget) {
    return this.source === other.source;
  }

  toDOM(view: EditorView) {
    const wrapper = document.createElement('div');
    wrapper.className = 'cm-md-table-wrapper';
    wrapper.contentEditable = 'false';
    const table = document.createElement('table');
    table.className = 'cm-md-table';
    const body = document.createElement('tbody');
    this.rows.forEach((row, rowIndex) => {
      const rowElement = document.createElement('tr');
      row.forEach((cellData, cellIndex) => {
        const cell = document.createElement(rowIndex === 0 ? 'th' : 'td');
        cell.contentEditable = 'true';
        cell.spellcheck = false;
        cell.innerHTML = renderTableCell(cellData.text);
        cell.style.textAlign = this.alignments[cellIndex] ?? 'left';
        cell.addEventListener('focus', () => {
          cell.textContent = cellData.text;
        });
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
          const nextValue = (cell.textContent ?? '').replace(/\r?\n/g, '<br>').replaceAll('|', '\\|');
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

function renderTableCell(source: string) {
  const html = micromark(source, { extensions: [gfm()], htmlExtensions: [gfmHtml()], allowDangerousHtml: true });
  return DOMPurify.sanitize(html, {
    ALLOWED_TAGS: ['p', 'br', 'strong', 'em', 'del', 'code', 'a'],
    ALLOWED_ATTR: ['href', 'title'],
  });
}

export class TaskWidget extends WidgetType {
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
    checkbox.contentEditable = 'false';
    if (this.checked) checkbox.append(iconSvg(Check, 13, 'lucide lucide-check', 3));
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

export class ListMarkerWidget extends WidgetType {
  constructor(readonly marker: string, readonly ordered: boolean) {
    super();
  }

  eq(other: ListMarkerWidget) {
    return this.marker === other.marker && this.ordered === other.ordered;
  }

  toDOM() {
    const marker = document.createElement('span');
    marker.className = `cm-md-list-marker${this.ordered ? ' is-ordered' : ''}`;
    marker.contentEditable = 'false';
    marker.textContent = this.marker;
    marker.setAttribute('aria-hidden', 'true');
    return marker;
  }
}

export class ImageWidget extends WidgetType {
  constructor(readonly source: string, readonly alt: string, readonly context: EditorContext, readonly size = '', readonly titleText = '') {
    super();
  }

  eq(other: ImageWidget) {
    return this.source === other.source && this.alt === other.alt && this.size === other.size && this.titleText === other.titleText;
  }

  toDOM() {
    const figure = document.createElement('span');
    figure.className = 'cm-md-image';
    figure.contentEditable = 'false';
    figure.dataset.menuContext = 'editor-asset';
    figure.dataset.linkTarget = this.source;
    figure.dataset.linkKind = /^(https?:\/\/)/.test(this.source) ? 'external' : 'asset';
    figure.dataset.markdown = `![${this.alt}](${this.source})`;
    figure.dataset.vaultId = this.context.vaultId;
    figure.dataset.noteId = this.context.noteId;
    if (/^(https?:\/\/|data:image\/|blob:)/.test(this.source)) {
      const image = document.createElement('img');
      image.src = this.source;
      image.alt = this.alt;
      image.title = this.titleText || this.alt;
      image.loading = 'lazy';
      const [width, height] = this.size.split('x');
      if (width && /^\d+$/.test(width)) image.width = Number(width);
      if (height && /^\d+$/.test(height)) image.height = Number(height);
      figure.append(image);
    } else {
      const placeholder = document.createElement('span');
      placeholder.className = 'cm-md-image-placeholder';
      placeholder.append(iconSvg(Image, 18, 'lucide lucide-image'), document.createTextNode(this.alt || this.source));
      figure.append(placeholder);
    }
    return figure;
  }
}

export class EmojiWidget extends WidgetType {
  constructor(readonly source: string, readonly emoji: string) {
    super();
  }

  eq(other: EmojiWidget) {
    return this.source === other.source && this.emoji === other.emoji;
  }

  toDOM() {
    const emoji = document.createElement('span');
    emoji.className = 'cm-md-emoji';
    emoji.contentEditable = 'false';
    emoji.textContent = this.emoji;
    emoji.title = this.source;
    emoji.setAttribute('aria-label', this.source);
    return emoji;
  }
}

export class RuleWidget extends WidgetType {
  toDOM() {
    const rule = document.createElement('div');
    rule.className = 'cm-md-rule';
    rule.contentEditable = 'false';
    return rule;
  }
}

export class MathWidget extends WidgetType {
  constructor(readonly source: string, readonly displayMode: boolean, readonly from: number, readonly to: number) {
    super();
  }

  eq(other: MathWidget) {
    return this.source === other.source && this.displayMode === other.displayMode && this.from === other.from && this.to === other.to;
  }

  toDOM(view: EditorView) {
    const container = document.createElement(this.displayMode ? 'div' : 'span');
    container.className = `cm-md-math${this.displayMode ? ' is-display' : ''}`;
    container.contentEditable = 'false';
    if (katexModule) {
      container.innerHTML = katexModule.renderToString(this.source, {
        displayMode: this.displayMode,
        throwOnError: true,
        strict: false,
        output: 'html',
      });
    } else {
      // 排版模块加载完成前先显示公式源码
      container.classList.add('is-pending');
      container.textContent = this.source;
      void loadKatex()
        .then(() => {
          if (view.dom.isConnected) view.dispatch({ effects: mathReady.of(null) });
        })
        .catch((error: unknown) => {
          container.classList.replace('is-pending', 'is-error');
          container.textContent = `公式排版模块加载失败：${error instanceof Error ? error.message : String(error)}`;
        });
    }
    container.addEventListener('click', () => {
      view.dispatch({ selection: { anchor: this.from } });
      view.focus();
    });
    return container;
  }

  override ignoreEvent() {
    return false;
  }
}

let mermaidSequence = 0;

export class MermaidWidget extends WidgetType {
  constructor(readonly source: string) {
    super();
  }

  eq(other: MermaidWidget) {
    return this.source === other.source;
  }

  toDOM(view: EditorView) {
    const container = document.createElement('div');
    container.className = 'cm-md-mermaid';
    container.contentEditable = 'false';
    container.setAttribute('role', 'img');
    container.setAttribute('aria-label', 'Mermaid 图表');
    const loading = document.createElement('span');
    loading.className = 'cm-md-diagram-loading';
    loading.textContent = '正在绘制图表…';
    container.append(loading);
    const id = `moni-mermaid-${mermaidSequence += 1}`;
    void import('mermaid').then(({ default: mermaid }) => {
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: 'strict',
        theme: document.documentElement.dataset.theme === 'dark' ? 'dark' : 'neutral',
      });
      return mermaid.render(id, this.source);
    }).then(({ svg, bindFunctions }) => {
      if (!container.isConnected) return;
      container.replaceChildren();
      container.innerHTML = svg;
      bindFunctions?.(container);
      view.requestMeasure();
    }).catch((error: unknown) => {
      if (container.isConnected) {
        container.textContent = `Mermaid 渲染失败：${error instanceof Error ? error.message : String(error)}`;
        container.setAttribute('role', 'alert');
      }
      throw error;
    });
    return container;
  }

  override ignoreEvent() {
    return false;
  }
}

export interface TocEntry {
  depth: number;
  text: string;
  position: number;
}

export class TocWidget extends WidgetType {
  constructor(readonly entries: TocEntry[], readonly source: string) {
    super();
  }

  eq(other: TocWidget) {
    return this.source === other.source;
  }

  toDOM(view: EditorView) {
    const container = document.createElement('nav');
    container.className = 'cm-md-toc';
    container.contentEditable = 'false';
    container.setAttribute('aria-label', '目录');
    const title = document.createElement('div');
    title.className = 'cm-md-toc-title';
    title.textContent = '目录';
    const list = document.createElement('ol');
    this.entries.forEach((entry) => {
      const item = document.createElement('li');
      item.style.paddingLeft = `${(entry.depth - 1) * 18}px`;
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = entry.text;
      button.addEventListener('click', () => {
        view.dispatch({ selection: { anchor: entry.position }, effects: EditorView.scrollIntoView(entry.position, { y: 'start', yMargin: 60 }) });
        view.focus();
      });
      item.append(button);
      list.append(item);
    });
    container.append(title, list);
    return container;
  }

  override ignoreEvent() {
    return false;
  }
}

export class FootnoteReferenceWidget extends WidgetType {
  constructor(readonly label: string, readonly number: number, readonly target: number) {
    super();
  }

  eq(other: FootnoteReferenceWidget) {
    return this.label === other.label && this.number === other.number && this.target === other.target;
  }

  toDOM(view: EditorView) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'cm-md-footnote-reference';
    button.contentEditable = 'false';
    button.textContent = `[${this.number}]`;
    button.title = `跳转到脚注 ${this.label}`;
    button.addEventListener('click', (event) => {
      event.preventDefault();
      view.dispatch({ selection: { anchor: this.target }, effects: EditorView.scrollIntoView(this.target, { y: 'center' }) });
      view.focus();
    });
    return button;
  }

  override ignoreEvent() {
    return false;
  }
}

export class FootnoteDefinitionWidget extends WidgetType {
  constructor(readonly number: number, readonly text: string, readonly target: number | null) {
    super();
  }

  eq(other: FootnoteDefinitionWidget) {
    return this.number === other.number && this.text === other.text && this.target === other.target;
  }

  toDOM(view: EditorView) {
    const container = document.createElement('div');
    container.className = 'cm-md-footnote-definition';
    container.contentEditable = 'false';
    const label = document.createElement('span');
    label.textContent = `${this.number}.`;
    const text = document.createElement('span');
    text.textContent = this.text;
    container.append(label, text);
    if (this.target !== null) {
      const back = document.createElement('button');
      back.type = 'button';
      back.textContent = '↩';
      back.title = '返回脚注引用';
      back.addEventListener('click', () => {
        if (this.target === null) return;
        view.dispatch({ selection: { anchor: this.target }, effects: EditorView.scrollIntoView(this.target, { y: 'center' }) });
        view.focus();
      });
      container.append(back);
    }
    return container;
  }

  override ignoreEvent() {
    return false;
  }
}

const calloutLabels: Record<string, string> = {
  note: '笔记', abstract: '摘要', summary: '摘要', tldr: '摘要', info: '信息', todo: '待办',
  tip: '提示', hint: '提示', important: '重要', success: '成功', check: '完成', done: '完成',
  question: '问题', help: '帮助', faq: '常见问题', warning: '警告', caution: '注意', attention: '注意',
  failure: '失败', fail: '失败', missing: '缺失', danger: '危险', error: '错误', bug: '缺陷',
  example: '示例', quote: '引用', cite: '引用',
};

export class CalloutWidget extends WidgetType {
  constructor(readonly type: string, readonly title: string, readonly foldable: boolean, readonly collapsed: boolean, readonly source: string, readonly onToggle: () => void) {
    super();
  }

  eq(other: CalloutWidget) {
    return this.source === other.source && this.collapsed === other.collapsed;
  }

  toDOM() {
    const container = document.createElement('div');
    container.className = `cm-md-callout-title cm-md-callout-tone-${this.type}`;
    container.contentEditable = 'false';
    const icon = document.createElement('span');
    icon.className = 'cm-md-callout-icon';
    icon.append(iconSvg(calloutIcon(this.type), 14, 'lucide'));
    const title = document.createElement('strong');
    title.textContent = this.title || calloutLabels[this.type] || this.type;
    container.append(icon, title);
    if (this.foldable) {
      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'cm-md-callout-toggle';
      toggle.title = this.collapsed ? '展开提示块' : '折叠提示块';
      toggle.setAttribute('aria-expanded', String(!this.collapsed));
      toggle.append(iconSvg(this.collapsed ? ChevronRight : ChevronDown, 17, this.collapsed ? 'lucide lucide-chevron-right' : 'lucide lucide-chevron-down'));
      toggle.addEventListener('pointerdown', (event) => {
        event.preventDefault();
        event.stopPropagation();
        this.onToggle();
      });
      toggle.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
      });
      toggle.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          event.stopPropagation();
          this.onToggle();
        }
      });
      container.append(toggle);
    }
    return container;
  }

  override ignoreEvent() {
    return false;
  }
}

function calloutIcon(type: string) {
  if (['tip', 'hint', 'important'].includes(type)) return Lightbulb;
  if (['success', 'check', 'done'].includes(type)) return CircleCheck;
  if (['question', 'help', 'faq'].includes(type)) return CircleHelp;
  if (['warning', 'caution', 'attention', 'danger', 'error'].includes(type)) return TriangleAlert;
  if (['failure', 'fail', 'missing', 'bug'].includes(type)) return CircleX;
  if (['quote', 'cite'].includes(type)) return Quote;
  if (type === 'example') return List;
  return Info;
}

export class LineBreakWidget extends WidgetType {
  toDOM() {
    const lineBreak = document.createElement('span');
    lineBreak.className = 'cm-md-html-break';
    lineBreak.contentEditable = 'false';
    lineBreak.setAttribute('aria-label', '换行');
    return lineBreak;
  }
}

export class HtmlBlockWidget extends WidgetType {
  constructor(readonly source: string) {
    super();
  }

  eq(other: HtmlBlockWidget) {
    return this.source === other.source;
  }

  toDOM() {
    const container = document.createElement('div');
    container.className = 'cm-md-html-block';
    container.contentEditable = 'false';
    container.innerHTML = DOMPurify.sanitize(this.source, {
      ALLOWED_TAGS: ['audio', 'video', 'source', 'iframe'],
      ALLOWED_ATTR: ['controls', 'preload', 'src', 'type', 'width', 'height', 'allowfullscreen', 'scrolling', 'frameborder', 'title'],
      ALLOWED_URI_REGEXP: /^(?:(?:https?|blob):|[^a-z]|[a-z+.-]+(?:[^a-z+.-:]|$))/i,
    });
    container.querySelectorAll('audio, video').forEach((media) => media.setAttribute('controls', ''));
    container.querySelectorAll('iframe').forEach((frame) => {
      frame.setAttribute('sandbox', 'allow-scripts allow-presentation');
      frame.setAttribute('loading', 'lazy');
      frame.setAttribute('referrerpolicy', 'no-referrer');
    });
    return container;
  }

  override ignoreEvent() {
    return false;
  }
}
