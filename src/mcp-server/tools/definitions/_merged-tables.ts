/**
 * @fileoverview Preserve RIS cell coordinates before node-html-markdown flattens a table.
 * @module mcp-server/tools/definitions/_merged-tables
 */
import {
  type NodeHtmlMarkdown,
  TranslatorCollection,
  type TranslatorConfigFactory,
} from 'node-html-markdown';

interface Cell {
  height: number;
  text: string;
  width: number;
}

interface Row {
  cells: Cell[];
  group: object | undefined;
}

/** HTML table span limits. Only a row span may be zero (through the end of its group). */
function span(
  cell: { getAttribute(name: string): string | null | undefined },
  attribute: 'rowspan' | 'colspan',
): number {
  const value = cell.getAttribute(attribute);
  if (!value) return 1;
  const n = Number.parseInt(value, 10);
  if (attribute === 'rowspan') return n >= 0 ? Math.min(n, 65534) : 1;
  return n > 0 ? Math.min(n, 1000) : 1;
}

/** Keep all source cells and their spans when repeating them would dwarf the document. */
function compact(rows: Row[]): string {
  return rows
    .map(({ cells }, i) => {
      const entries = cells.map(
        ({ text, width, height }) => `[rowspan=${height}, colspan=${width}] ${text}`,
      );
      return `Row ${i + 1}: ${entries.join(' | ')}`;
    })
    .join('  \n');
}

/**
 * Walk each row group independently. Outstanding row spans occupy slots before a new
 * cell is placed. Charge both carried text and padding to the widest row against the
 * same document-wide allowance, so nesting cannot multiply the available space.
 */
function render(rows: Row[], nested: boolean, expansion: { remaining: number }): string {
  let repeated = 0;
  const grid: string[][] = [];
  let width = 0;
  const carried = new Map<number, { end: number; text: string }>();
  for (const [i, row] of rows.entries()) {
    if (rows[i - 1]?.group !== row.group) carried.clear();
    const values: string[] = [];
    for (const [column, cell] of carried) {
      if (cell.end <= i) carried.delete(column);
      else {
        values[column] = cell.text;
        repeated += cell.text.length;
      }
    }
    let at = 0;
    for (const cell of row.cells) {
      while (values[at] !== undefined) at++;
      if ((at + cell.width) * rows.length * 4 + repeated > expansion.remaining)
        return compact(rows);
      const end = cell.height === 0 ? rows.length : i + cell.height;
      for (let j = 0; j < cell.width; j++, at++) {
        if (values[at] !== undefined) return compact(rows);
        const text = j === 0 ? cell.text : '←';
        values[at] = text;
        if (end > i + 1) carried.set(at, { text, end });
      }
    }
    width = Math.max(width, values.length);
    if (width * rows.length * 4 + repeated > expansion.remaining) return compact(rows);
    grid.push(values);
  }
  if (!width) return '';
  expansion.remaining -= width * rows.length * 4 + repeated;
  const lines = grid.map((row) => {
    row.length = width;
    return nested ? row.join(' / ') : `| ${row.join(' | ')} |`;
  });
  if (nested) return lines.join(' ; ');
  lines.splice(1, 0, `|${' --- |'.repeat(width)}`);
  return lines.join('\n');
}

/**
 * Use the library's own renderer on ordinary tables. For a merged table collect the
 * translated cell bodies directly so escaped pipes, links and images stay inside their
 * cells. Nested tables have their own layout and remain inline in the enclosing cell.
 */
export function installMergedTables(converter: NodeHtmlMarkdown, htmlLength: number): void {
  // Linear in source size across all tables. Count layout characters, not UTF-8 payload bytes.
  const expansion = { remaining: htmlLength * 16 };
  const standard = converter.translators.get('table');
  converter.translators.set('tr', { preserveIfEmpty: true });
  const table =
    (nested: boolean): TranslatorConfigFactory =>
    (ctx) => {
      const merged = [...ctx.node.querySelectorAll('[rowspan],[colspan]')].some(
        (cell) => span(cell, 'rowspan') !== 1 || span(cell, 'colspan') !== 1,
      );
      if (!merged) {
        if (nested) return {};
        return typeof standard === 'function' ? standard(ctx) : standard;
      }
      const rows: Row[] = [];
      const translators = new TranslatorCollection();
      translators.set('caption', converter.tableTranslators.get('caption'));
      translators.set('tr', ({ parent }) => {
        const cells: Cell[] = [];
        rows.push({ group: parent, cells });
        const row = new TranslatorCollection();
        row.set('td,th', ({ node }) => ({
          childTranslators: converter.tableCellTranslators,
          postprocess: ({ content }) => {
            cells.push({
              height: span(node, 'rowspan'),
              width: span(node, 'colspan'),
              text: content
                .trim()
                .replaceAll('|', '\\|')
                .replace(/[\r\n]+/gu, ' '),
            });
            return '';
          },
        }));
        return { childTranslators: row };
      });
      return {
        surroundingNewlines: nested ? false : 2,
        childTranslators: translators,
        postprocess: ({ tableMeta }) => {
          const body = render(rows, nested, expansion);
          return tableMeta?.caption ? `${tableMeta.caption}\n${body}` : body;
        },
      };
    };
  converter.translators.set('table', table(false));
  converter.tableCellTranslators.set('table', table(true));
}
