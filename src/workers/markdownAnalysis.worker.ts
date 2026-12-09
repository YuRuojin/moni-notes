import { markdown } from '@codemirror/lang-markdown';
import { markdownSyntaxExtensions } from '../editor/syntax';
import type { DocumentAnalysis, LinkInfo } from '../lib/analysisTypes';

const language = markdown({ extensions: markdownSyntaxExtensions }).language;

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

self.onmessage = (event: MessageEvent<{ id: number; source: string }>) => {
  self.postMessage({ id: event.data.id, analysis: analyze(event.data.source) });
};
