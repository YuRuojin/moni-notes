import { markdown } from '@codemirror/lang-markdown';
import { markdownSyntaxExtensions } from '../editor/syntax';
import type { DocumentAnalysis, LinkInfo, WikiRenameResult } from '../lib/analysisTypes';

const language = markdown({ extensions: markdownSyntaxExtensions }).language;

type Request =
  | { id: number; type: 'analyze'; source: string }
  | { id: number; type: 'rename'; documents: { noteId: string; source: string }[]; oldName: string; newName: string };

type Response =
  | { id: number; type: 'analyze'; analysis: DocumentAnalysis }
  | { id: number; type: 'rename'; results: WikiRenameResult[] };

function analyze(source: string): DocumentAnalysis {
  const analysis: DocumentAnalysis = { headings: [], links: [] };
  let currentSection: string | null = null;
  language.parser.parse(source).iterate({
    enter(node) {
      const heading = /^ATXHeading([1-6])$/.exec(node.name);
      if (heading) {
        const marker = node.node.getChild('HeaderMark');
        const text = source.slice(marker?.to ?? node.from, node.to).trim();
        currentSection = text;
        analysis.headings.push({ id: `heading-${node.from}`, text, level: Number(heading[1]), position: node.from });
        return false;
      }
      if (node.name === 'WikiLink') {
        const inner = source.slice(node.from + 2, node.to - 2);
        const [targetWithHeading, alias] = inner.split('|');
        const target = targetWithHeading.split('#')[0].trim();
        if (target) analysis.links.push({ kind: 'wiki', target, label: alias?.trim() || targetWithHeading.trim(), position: node.from, section: currentSection });
        return false;
      }
      if (node.name === 'Link') {
        const url = node.node.getChild('URL');
        if (!url) return false;
        const marks = node.node.getChildren('LinkMark');
        const label = marks.length >= 2 ? source.slice(marks[0].to, marks[1].from).trim() : source.slice(node.from, node.to);
        const link: LinkInfo = {
          kind: 'markdown',
          target: source.slice(url.from, url.to),
          label: label || source.slice(url.from, url.to),
          position: node.from,
          section: currentSection,
        };
        analysis.links.push(link);
        return false;
      }
      return true;
    },
  });
  return analysis;
}

function renameWikiLinks(documents: { noteId: string; source: string }[], oldName: string, newName: string): WikiRenameResult[] {
  return documents.map(({ noteId, source }) => {
    const edits: WikiRenameResult['edits'] = [];
    language.parser.parse(source).iterate({
      enter(node) {
        if (node.name !== 'WikiLink') return true;
        const inner = source.slice(node.from + 2, node.to - 2);
        const target = inner.split('|')[0].split('#')[0].trim();
        if (target !== oldName) return false;
        edits.push({ from: node.from + 2, to: node.from + 2 + oldName.length, insert: newName });
        return false;
      },
    });
    return { noteId, edits };
  });
}

self.onmessage = (event: MessageEvent<Request>) => {
  const request = event.data;
  if (request.type === 'analyze') {
    const response: Response = { id: request.id, type: 'analyze', analysis: analyze(request.source) };
    self.postMessage(response);
  } else {
    const response: Response = { id: request.id, type: 'rename', results: renameWikiLinks(request.documents, request.oldName, request.newName) };
    self.postMessage(response);
  }
};
