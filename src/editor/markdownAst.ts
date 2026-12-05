import { fromMarkdown } from 'mdast-util-from-markdown';
import { math } from 'micromark-extension-math';
import { mathFromMarkdown } from 'mdast-util-math';
import { gfm } from 'micromark-extension-gfm';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import type { Definition, FootnoteDefinition, FootnoteReference, Root, RootContent } from 'mdast';
import type { TocEntry } from './markdownWidgets';



export interface MarkdownDocumentAnalysis {
  root: Root;
  definitions: Map<string, Definition>;
  footnotes: Map<string, FootnoteReference[]>;
  footnoteDefinitions: Map<string, FootnoteDefinition>;
  headings: TocEntry[];
}

export function analyzeMarkdown(source: string): MarkdownDocumentAnalysis {
  const root = fromMarkdown(source, {
    extensions: [math(), gfm()],
    mdastExtensions: [mathFromMarkdown(), gfmFromMarkdown()],
  });
  const definitions = new Map<string, Definition>();
  const footnotes = new Map<string, FootnoteReference[]>();
  const footnoteDefinitions = new Map<string, FootnoteDefinition>();
  const headings: TocEntry[] = [];
  visit(root, (node) => {
    if (node.type === 'definition') definitions.set(node.identifier, node);
    if (node.type === 'footnoteReference') {
      const references = footnotes.get(node.identifier) ?? [];
      references.push(node);
      footnotes.set(node.identifier, references);
    }
    if (node.type === 'footnoteDefinition') footnoteDefinitions.set(node.identifier, node);
    if (node.type === 'heading') {
      headings.push({ depth: node.depth, text: plainText(node), position: range(node).from });
    }
  });
  return { root, definitions, footnotes, footnoteDefinitions, headings };
}

export function visit(node: Root | RootContent, callback: (node: RootContent) => void) {
  if (node.type !== 'root') callback(node);
  if ('children' in node) {
    node.children.forEach((child) => visit(child, callback));
  }
}

export function range(node: RootContent) {
  const position = node.position;
  if (!position || position.start.offset === undefined || position.end.offset === undefined) {
    throw new Error(`Markdown ${node.type} 节点缺少源码位置。`);
  }
  return { from: position.start.offset, to: position.end.offset };
}

export function plainText(node: RootContent): string {
  if ('value' in node) return node.value;
  if ('children' in node) return node.children.map(plainText).join('');
  return '';
}
