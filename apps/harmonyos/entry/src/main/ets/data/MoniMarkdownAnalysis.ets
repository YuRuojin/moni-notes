import { MainReader } from '@luvi/lv-markdown-in/src/main/ets/enhance/mainThreadReader/reater';
import { WorkerParseReq, WorkerStringResp, WorkerTreeNodeResp } from '@luvi/lv-markdown-in/src/main/ets/enhance/model/WorkerParam';
import { ImageNode, InlineCodeNode, LatexNode, LinkNode, TableNode, TextNode, TreeNode } from '@luvi/lv-markdown-in/src/main/ets/enhance/model/TreeNode';
import { MoniNote } from '../model/MoniModels';

const PARSE_REQUEST_KEY: string = 'parse';
// 解析器遇到这些 HTML 标签时会把整篇正文交给 HTML 转换；把标签首字符换成等长的全角字符后，解析结果对应原始正文
const HTML_TAG_PATTERN: RegExp = /<(?:h[1-6]|p|div|span|br|ul|ol|li|table|thead|tbody|tr|td|th|a|img|blockquote|pre|code|font)\b[\s/>]/gi;
const WIKI_LINK_PATTERN: RegExp = /\[\[([\s\S]*?)\]\]/g;
const ALIGN_WINDOW: number = 8192;
const TARGET_CACHE_LIMIT: number = 512;
const HASH: number = 35;
const GREATER_THAN: number = 62;
const SPACE: number = 32;
const TAB: number = 9;

export class MoniHeading {
  key: string;
  text: string;
  level: number;
  position: number;

  constructor(key: string, text: string, level: number, position: number) {
    this.key = key;
    this.text = text;
    this.level = level;
    this.position = position;
  }
}

export class MoniLink {
  key: string;
  kind: string;
  label: string;
  target: string;
  section: string;

  constructor(key: string, kind: string, label: string, target: string, section: string) {
    this.key = key;
    this.kind = kind;
    this.label = label;
    this.target = target;
    this.section = section;
  }
}

export class MoniAnalysis {
  headings: MoniHeading[];
  links: MoniLink[];

  constructor(headings: MoniHeading[], links: MoniLink[]) {
    this.headings = headings;
    this.links = links;
  }
}

export class MoniBacklink {
  relativePath: string;
  title: string;

  constructor(relativePath: string, title: string) {
    this.relativePath = relativePath;
    this.title = title;
  }
}

class MoniCachedTargets {
  signature: string;
  targets: string[];

  constructor(signature: string, targets: string[]) {
    this.signature = signature;
    this.targets = targets;
  }
}

class MoniLineMarker {
  offset: number;
  level: number;

  constructor(offset: number, level: number) {
    this.offset = offset;
    this.level = level;
  }
}

function isBlank(character: number): boolean {
  return character === SPACE || character === TAB;
}

function plainText(nodes: TreeNode[]): string {
  let text: string = '';
  for (const node of nodes) {
    if (node.type === 'text' || node.type === 'inlineCode' || node.type === 'inlineHtmlFont') {
      text += (node as TextNode).text;
    } else if (node.type === 'image') {
      text += node.alt ?? '';
    } else if (node.type !== 'table' && node.children !== undefined) {
      text += plainText(node.children as TreeNode[]);
    }
  }
  return text;
}

// 段落、列表项、引用块与表格单元格是行内内容的容器
function isTextBlock(node: TreeNode): boolean {
  return node.type === 'paragraph' || node.type === 'listItem' || node.type === 'blockquote' ||
    node.type === 'tableCell';
}

// 一个块内的行内文本。解析器可能在特殊标记（例如引用的 [!TIP]）之后把文本拆成多个节点，
// 按块拼接后才能识别跨越节点的 Wiki 链接；嵌套的块由各自处理
function inlineText(nodes: TreeNode[]): string {
  let text: string = '';
  for (const node of nodes) {
    if (node.type === 'text' || node.type === 'inlineCode' || node.type === 'inlineHtmlFont') {
      text += (node as TextNode).text;
    } else if (node.type === 'image') {
      text += node.alt ?? '';
    } else if (node.type === 'table' || isTextBlock(node)) {
      continue;
    } else if (node.children !== undefined) {
      text += inlineText(node.children as TreeNode[]);
    }
  }
  return text;
}

// 小标题所在行的定位起点：第一个在源码中逐字出现的文本片段
function firstLeaf(nodes: TreeNode[]): string {
  for (const node of nodes) {
    if (node.type === 'text' || node.type === 'inlineCode' || node.type === 'inlineHtmlFont') {
      if ((node as TextNode).text.trim().length > 0) {
        return (node as TextNode).text;
      }
    } else if (node.type === 'image') {
      return node.alt !== undefined && node.alt.length > 0 ? node.alt : node.url;
    } else if (node.type === 'link') {
      const nested: string = firstLeaf(node.children);
      return nested.length > 0 ? nested : node.url;
    } else if (node.type !== 'table' && node.children !== undefined) {
      const nested: string = firstLeaf(node.children as TreeNode[]);
      if (nested.length > 0) {
        return nested;
      }
    }
  }
  return '';
}

class MoniSourceAnalysis {
  private readonly source: string;
  private readonly headings: MoniHeading[] = [];
  private readonly links: MoniLink[] = [];
  private readonly targets: string[] = [];
  private cursor: number = 0;
  private section: string = '';
  private collectingLinks: boolean = true;

  constructor(source: string) {
    this.source = source;
  }

  run(tree: TreeNode[]): MoniAnalysis {
    this.walk(tree);
    return new MoniAnalysis(this.headings, this.links);
  }

  targetsOf(tree: TreeNode[]): string[] {
    this.walk(tree);
    return this.targets;
  }

  private walk(nodes: TreeNode[]): void {
    for (const node of nodes) {
      this.visit(node);
    }
  }

  private visit(node: TreeNode): void {
    if (node.type === 'heading') {
      this.visitHeading(node.level, node.children);
    } else if (isTextBlock(node)) {
      if (this.collectingLinks && node.children !== undefined) {
        this.scanWikiLinks(inlineText(node.children as TreeNode[]));
      }
      if (node.children !== undefined) {
        this.walk(node.children as TreeNode[]);
      }
    } else if (node.type === 'text' || node.type === 'inlineHtmlFont') {
      this.align((node as TextNode).text);
    } else if (node.type === 'inlineCode') {
      this.align((node as InlineCodeNode).text);
    } else if (node.type === 'codeBlock' || node.type === 'latex') {
      // 代码与公式里的方括号属于正文内容，不计入链接
      this.align((node as LatexNode).text);
    } else if (node.type === 'image') {
      this.align(node.alt ?? '');
      this.align(node.url);
    } else if (node.type === 'table') {
      this.visitTable(node);
    } else if (node.type === 'link') {
      this.visitLink(node);
    } else if (node.children !== undefined) {
      this.walk(node.children as TreeNode[]);
    }
  }

  private visitHeading(level: number, children: TreeNode[]): void {
    const text: string = plainText(children).trim();
    const marker: number = this.anchorHeading(level, firstLeaf(children));
    const position: number = marker >= 0 ? marker : this.cursor;
    this.headings.push(new MoniHeading(`heading-${this.headings.length}`, text.length > 0 ? text : '未命名标题',
      level, position));
    this.section = text;
    this.collectingLinks = false;
    this.walk(children);
    this.collectingLinks = true;
    this.cursor = Math.max(this.cursor, this.lineEnd(position));
  }

  private visitLink(node: LinkNode): void {
    if (this.collectingLinks) {
      const label: string = plainText(node.children).trim();
      this.links.push(new MoniLink(`link-${this.links.length}`, 'markdown', label.length > 0 ? label : node.url,
        node.url, this.section));
    }
    this.walk(node.children);
    this.align(node.url);
  }

  private visitTable(node: TableNode): void {
    this.align(node.rawMarkdown);
    for (const cell of node.header) {
      this.walk(cell.children as TreeNode[]);
    }
    for (const row of node.rows) {
      for (const cell of row.children) {
        this.walk(cell.children as TreeNode[]);
      }
    }
  }

  private scanWikiLinks(text: string): void {
    WIKI_LINK_PATTERN.lastIndex = 0;
    let match: RegExpExecArray | null = WIKI_LINK_PATTERN.exec(text);
    while (match !== null) {
      const inner: string = match[1];
      const separator: number = inner.indexOf('|');
      const withHeading: string = separator < 0 ? inner : inner.substring(0, separator);
      const alias: string = separator < 0 ? '' : inner.substring(separator + 1);
      const anchor: number = withHeading.indexOf('#');
      const target: string = (anchor < 0 ? withHeading : withHeading.substring(0, anchor)).trim();
      if (target.length > 0) {
        this.targets.push(target);
        const label: string = alias.trim().length > 0 ? alias.trim() : withHeading.trim();
        this.links.push(new MoniLink(`link-${this.links.length}`, 'wiki', label, target, this.section));
      }
      match = WIKI_LINK_PATTERN.exec(text);
    }
  }

  // 把一段解析文本顺序对齐到源码；窗口内不存在时保持游标，返回 -1
  private align(fragment: string): number {
    if (fragment.length === 0) {
      return -1;
    }
    const found: number = this.source.indexOf(fragment, this.cursor);
    if (found < 0 || found > this.cursor + ALIGN_WINDOW) {
      return -1;
    }
    this.cursor = found + fragment.length;
    return found;
  }

  // 小标题所在的行由首个文本片段定位，并要求该行的标题级别与解析结果一致
  private anchorHeading(level: number, fragment: string): number {
    if (fragment.trim().length > 0) {
      const limit: number = this.cursor + ALIGN_WINDOW;
      let search: number = this.cursor;
      while (search < limit) {
        const found: number = this.source.indexOf(fragment, search);
        if (found < 0 || found >= limit) {
          break;
        }
        const marker: MoniLineMarker | null = this.markerAt(this.lineStart(found));
        if (marker !== null && marker.level === level && marker.offset + level < found) {
          return marker.offset;
        }
        search = found + 1;
      }
    }
    return this.nextHeadingLine(level);
  }

  private nextHeadingLine(level: number): number {
    let lineStart: number = this.lineStart(this.cursor);
    while (lineStart < this.source.length) {
      const marker: MoniLineMarker | null = this.markerAt(lineStart);
      if (marker !== null && marker.level === level) {
        return marker.offset;
      }
      lineStart = this.source.indexOf('\n', lineStart) + 1;
      if (lineStart === 0) {
        break;
      }
    }
    return -1;
  }

  // 行首经过引用标记之后紧接着 1 到 6 个 # 与一个空格，与解析器识别小标题的条件相同
  private markerAt(lineStart: number): MoniLineMarker | null {
    let index: number = lineStart;
    let probe: number = lineStart;
    while (probe < this.source.length && isBlank(this.source.charCodeAt(probe))) {
      probe += 1;
    }
    while (probe < this.source.length && this.source.charCodeAt(probe) === GREATER_THAN) {
      index = probe + 1;
      if (index < this.source.length && isBlank(this.source.charCodeAt(index))) {
        index += 1;
      }
      probe = index;
      while (probe < this.source.length && isBlank(this.source.charCodeAt(probe))) {
        probe += 1;
      }
    }
    let level: number = 0;
    while (level < 6 && index + level < this.source.length && this.source.charCodeAt(index + level) === HASH) {
      level += 1;
    }
    if (level === 0 || index + level >= this.source.length || !isBlank(this.source.charCodeAt(index + level))) {
      return null;
    }
    return new MoniLineMarker(index, level);
  }

  private lineStart(offset: number): number {
    return this.source.lastIndexOf('\n', offset - 1) + 1;
  }

  private lineEnd(offset: number): number {
    const end: number = this.source.indexOf('\n', offset);
    return end < 0 ? this.source.length : end;
  }
}

function parseRequest(markdown: string): WorkerParseReq {
  // 桌面端只列出 ATX 小标题，这里保持 Setext 标题关闭
  return {
    key: PARSE_REQUEST_KEY,
    data: {
      text: markdown.replace(HTML_TAG_PATTERN, (tag: string): string => `＜${tag.substring(1)}`),
      parseOptions: { setextHeading: false }
    }
  };
}

async function parseTree(markdown: string): Promise<TreeNode[]> {
  const pending: Promise<WorkerTreeNodeResp | WorkerStringResp> = MainReader.reader(parseRequest(markdown));
  const response: WorkerTreeNodeResp | WorkerStringResp = await pending;
  if (typeof response.data === 'string') {
    throw new Error(`Markdown 解析返回了文本结果：${response.data}`);
  }
  return (response as WorkerTreeNodeResp).data;
}

export async function analyzeMoniMarkdown(markdown: string): Promise<MoniAnalysis> {
  // 空笔记没有可解析的内容，解析器也不接受空文本
  if (markdown.trim().length === 0) {
    return new MoniAnalysis([], []);
  }
  return new MoniSourceAnalysis(markdown).run(await parseTree(markdown));
}

const targetCache: Map<string, MoniCachedTargets> = new Map<string, MoniCachedTargets>();

// 笔记链接索引按文件大小与修改时间失效，打开面板时不重复解析没有变化的笔记
async function wikiTargets(note: MoniNote): Promise<string[]> {
  if (!note.content.includes('[[') || note.content.trim().length === 0) {
    return [];
  }
  const signature: string = `${note.size}:${note.modifiedAt}`;
  const cached: MoniCachedTargets | undefined = targetCache.get(note.relativePath);
  if (cached !== undefined && cached.signature === signature) {
    return cached.targets;
  }
  if (targetCache.size >= TARGET_CACHE_LIMIT) {
    targetCache.clear();
  }
  const targets: string[] = new MoniSourceAnalysis(note.content).targetsOf(await parseTree(note.content));
  targetCache.set(note.relativePath, new MoniCachedTargets(signature, targets));
  return targets;
}

// 链接到当前笔记的其他笔记，每篇来源保留一条
export async function moniBacklinks(note: MoniNote, notes: MoniNote[]): Promise<MoniBacklink[]> {
  const backlinks: MoniBacklink[] = [];
  for (const candidate of notes) {
    if (candidate.relativePath === note.relativePath || !candidate.content.includes(`[[${note.title}`)) {
      continue;
    }
    const targets: string[] = await wikiTargets(candidate);
    if (targets.includes(note.title)) {
      backlinks.push(new MoniBacklink(candidate.relativePath, candidate.title));
    }
  }
  return backlinks;
}
