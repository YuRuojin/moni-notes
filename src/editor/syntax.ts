import { GFM, type InlineContext, type MarkdownConfig } from '@lezer/markdown';
import { tags } from '@lezer/highlight';

const highlightDelimiter = { resolve: 'Highlight', mark: 'HighlightMark' };

const Highlight: MarkdownConfig = {
  defineNodes: [
    { name: 'Highlight', style: { 'Highlight/...': tags.content } },
    { name: 'HighlightMark', style: tags.processingInstruction },
  ],
  parseInline: [{
    name: 'Highlight',
    parse(context, next, position) {
      if (next !== 61 || context.char(position + 1) !== 61 || context.char(position + 2) === 61) return -1;
      const before = context.slice(position - 1, position);
      const after = context.slice(position + 2, position + 3);
      const spaceBefore = /\s|^$/.test(before);
      const spaceAfter = /\s|^$/.test(after);
      return context.addDelimiter(highlightDelimiter, position, position + 2, !spaceAfter, !spaceBefore);
    },
    after: 'Emphasis',
  }],
};

const wikiDelimiter = { resolve: 'WikiLink', mark: 'WikiLinkMark' };

const WikiLink: MarkdownConfig = {
  defineNodes: [
    { name: 'WikiLink', style: { 'WikiLink/...': tags.link } },
    { name: 'WikiLinkMark', style: tags.processingInstruction },
  ],
  parseInline: [
    {
      name: 'WikiLinkOpen',
      parse(context: InlineContext, next, position) {
        if (next !== 91 || context.char(position + 1) !== 91 || context.char(position + 2) === 91) return -1;
        return context.addDelimiter(wikiDelimiter, position, position + 2, true, false);
      },
      before: 'Link',
    },
    {
      name: 'WikiLinkClose',
      parse(context: InlineContext, next, position) {
        if (next !== 93 || context.char(position + 1) !== 93) return -1;
        return context.addDelimiter(wikiDelimiter, position, position + 2, false, true);
      },
      before: 'Link',
    },
  ],
};

export const markdownSyntaxExtensions = [GFM, Highlight, WikiLink];
