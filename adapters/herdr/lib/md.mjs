// Messages as Markdown in the board (a question, an answer, a note, a description): lists,
// code, emphasis, tables rendered for the terminal by md/ (copied from feature-review);
// plain text looks as it did. Rows of [text, style] segments, as the board draws them.
import { parseDoc } from './md/parse.mjs';
import { renderBlock } from './md/render.mjs';
export { STYLE as MD_STYLE } from './md/term.mjs';

/**
 * `text` as rows `width` wide: `indent` before each, `style` under each segment's own (a
 * colour for the whole message: the segment's, e.g. code, wins). Blocks apart by an empty row.
 */
export function mdRows(text, width, { indent = '', style = '' } = {}) {
  const rows = [];
  const w = Math.max(10, width - indent.length);
  parseDoc(String(text ?? '')).forEach((b, i) => {
    // a line break in a paragraph stays one (as the text was written; Markdown would join them)
    if (b.kind === 'para') b = { ...b, lines: b.lines.map((l, j, a) => (j < a.length - 1 ? l.replace(/\s*$/, '  ') : l)) };
    if (i) rows.push([[indent, '']]);
    for (const r of renderBlock(b, { width: w, highlight: 'builtin' })) rows.push([[indent, ''], ...r.segs.map(([t, s]) => [t, [style, s].filter(Boolean).join(' ')])]);
  });
  return rows;
}

/** A message's Markdown marks taken out, for one-line places (a row, a summary). */
export const mdPlain = (s) =>
  String(s ?? '')
    .replace(/^\s*(```|~~~).*$/gm, '')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '• ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/(^|[^\w*])\*([^*\n]+)\*(?=[^\w*]|$)/g, '$1$2')
    .replace(/`([^`\n]*)`/g, '$1');
