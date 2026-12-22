/**
 * @fileoverview RIS HTML conversion at the shared tool and resource boundary.
 * @module tests/tools/document-markdown
 */
import { describe, expect, it } from 'vitest';
import {
  segmentDocument,
  toMarkdown,
} from '@/mcp-server/tools/definitions/ris-get-document.tool.js';
import { readCommonMark } from './_wire.js';

function convert(html: string): string {
  return toMarkdown(
    html,
    'https://ogd.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40232127/NOR40232127.html',
  ).markdown;
}

const plain = '<table><tr><th>A</th><td>B</td></tr><tr><td>c|d</td><td></td></tr></table>';
const original = '| A    | B |\n| ---- | - |\n| c\\|d |   |';

it('retains ordinary cell padding, escaped pipes, empty cells and Unicode powers', () => {
  expect(convert(plain)).toBe(original);
  expect(convert(plain.replace('<th>', '<th rowspan="1" colspan="1">'))).toBe(original);
  expect(convert('<span>m²</span> / m³')).toBe('m² / m³');
});

describe('raised and lowered text', () => {
  it('braces before a visible sibling and leaves supplementary characters intact', () => {
    expect(
      readCommonMark(
        convert('<span class="Hoch">1</span><span class="sr-only">two</span><span>β</span> 𐐀𐠀'),
      ),
    ).toBe('^{1}β 𐐀𐠀');
  });
  it('preserves the published powers and multiplication dot of NOR40232127', () => {
    const html =
      '1 bar = 10<span class="Hoch">5</span> Pa; 1 Pa = 1 N <span class="Hoch">.</span> m<span class="Hoch">-2</span>';
    expect(readCommonMark(convert(html))).toBe('1 bar = 10^5 Pa; 1 Pa = 1 N · m^-2');
  });

  it('distinguishes chemical subscripts, nested text, link text and footnotes', () => {
    const html =
      '<a href="/x">H<span class="Tief"><span class="Fett">2</span></span>O</a> 40<span class="FNZeichen">1</span>) x<span class="Hoch">a b</span>';
    expect(readCommonMark(convert(html))).toBe('⟨a⟩H_{2}O⟨/a⟩ 40^1) x^{a b}');
  });

  it('preserves literal markers between emphasis, ignores hidden twins and leaves blank runs unmarked', () => {
    const html =
      '<i>x</i><span class="Tief">a</span> <i>y</i><span class="Tief">b</span> <span class="Hoch sr-only">twin</span><span class="Hoch"> </span>(Anm. 1)';
    expect(readCommonMark(convert(html))).toBe('⟨em⟩x⟨/em⟩_a ⟨em⟩y⟨/em⟩_b (Anm. 1)');
  });

  it('recognizes a raised footnote after a statutory marker', () => {
    const text = convert(
      '<h2>§ 1<span class="Hoch">1</span>)</h2><p>Text</p><h2>§ 2.</h2><p>Ende</p>',
    );
    expect(segmentDocument(text).map(({ name }) => name)).toEqual(['§ 1', '§ 2']);
  });
});

describe('merged cells', () => {
  it('keeps both overlapping values with explicit spans in malformed tables', () => {
    const text = convert(
      '<table><tr><td>A</td><td rowspan="2">B</td></tr><tr><td colspan="2">C</td></tr></table>',
    );
    expect(text).toContain('[rowspan=2, colspan=1] B');
    expect(text).toContain('[rowspan=1, colspan=2] C');
  });
  it('preserves images, captions, links and inline nested table cells', () => {
    const html =
      '<table><caption>Limits</caption><tr><td rowspan="2"><img src="/a.gif"/></td><td><table><tr><td colspan="2">a</td><td>b</td></tr></table></td></tr><tr><td><a href="/test">C</a></td></tr></table>';
    const text = convert(html);
    expect(text).toContain('__Limits__');
    expect(text).toContain('a / ← / b');
    expect(text.match(/https:\/\/ogd.ris.bka.gv.at\/a.gif/g)).toHaveLength(2);
    expect(text).toContain('[C](/test)');
  });
  it('retains each cell and its span when a dense layout is disproportionate', () => {
    const html =
      '<table><tr><td colspan="999999999999">first</td></tr><tr><td rowspan="invalid">last</td></tr></table>';
    expect(convert(html)).toContain('[rowspan=1, colspan=1000] first');
    expect(convert(html)).toContain('[rowspan=1, colspan=1] last');
  });
  it('keeps rows fully covered by one cell', () => {
    expect(convert('<table><tr><td rowspan="2">X</td></tr><tr></tr></table>').split('\n')).toEqual([
      '| X |',
      '| --- |',
      '| X |',
    ]);
  });
  it('carries combined spans across body rows without leaking to the next table', () => {
    const html =
      '<table><tr><th rowspan="2">Stufe</th><th colspan="2">Gruppe</th></tr><tr><th>A 1</th><th>A 2</th></tr><tr><td rowspan="2" colspan="2">40<span class="Hoch">1</span>)<span class="sr-only">one</span></td><td>a</td></tr><tr><td>b</td></tr></table>';
    const md = convert(html + plain);
    expect(
      md
        .split('\n')
        .slice(0, 5)
        .map((row) =>
          row
            .split('|')
            .slice(1, -1)
            .map((s) => s.trim()),
        ),
    ).toEqual([
      ['Stufe', 'Gruppe', '←'],
      [expect.any(String), expect.any(String), expect.any(String)],
      ['Stufe', 'A 1', 'A 2'],
      ['40^1)', '←', 'a'],
      ['40^1)', '←', 'b'],
    ]);
    expect(md.endsWith(original)).toBe(true);
  });
  it('resets rowspan zero at each row group and skips occupied interior cells', () => {
    const html =
      '<table><tbody><tr><td>1</td><td rowspan="0">X</td><td>2</td></tr><tr><td>3</td><td>4</td></tr></tbody><tbody><tr><td>5</td><td>6</td><td>7</td></tr></tbody></table>';
    expect(convert(html)).toMatch(/\| 3 +\| X +\| 4 +\|\n\| 5 +\| 6 +\| 7 +\|/);
  });
});
