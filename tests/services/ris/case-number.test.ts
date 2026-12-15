/**
 * @fileoverview The Geschäftszahl comparison, tabled once at its own seam: which stored numbers a
 * cite is carried by, in which role and rank, over 170 real records — one per court, document
 * type, and number shape, taken from RIS on 2026-12-15 (`tests/fixtures/ris/case-numbers.json`) —
 * plus the "und andere" spellings dropped before a search, and the time on caller-sized cites.
 * Fully offline.
 * @module tests/services/ris/case-number.test
 */

import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { matchCaseNumber, searchedCaseNumber } from '@/services/ris/case-number.js';
import type { RisHit } from '@/services/ris/types.js';

interface StoredRecord {
  readonly caseNumbers: readonly string[];
  readonly court: string;
  readonly documentNumber: string;
  readonly documentType: 'Rechtssatz' | 'Text' | null;
}

const CORPUS = JSON.parse(
  readFileSync(new URL('../../fixtures/ris/case-numbers.json', import.meta.url), 'utf8'),
) as StoredRecord[];

/** A record as the normalizer hands it over: UPTS files under Sonstige, GBK without a type. */
function hitOf({ caseNumbers, court, documentNumber, documentType }: StoredRecord): RisHit {
  return {
    documentNumber,
    metadata: {
      caseNumbers,
      controller: court === 'upts' ? 'Sonstige' : 'Judikatur',
      ...(documentType !== null && { decisionDocumentType: documentType }),
    },
  } as unknown as RisHit;
}

/** A decision text stored under `caseNumbers`. */
const text = (...caseNumbers: string[]) =>
  hitOf({ caseNumbers, court: 'vfgh', documentNumber: 'T', documentType: 'Text' });
const headnote = (...caseNumbers: string[]) =>
  hitOf({ caseNumbers, court: 'vfgh', documentNumber: 'R', documentType: 'Rechtssatz' });

const carries = (cited: string, hit: RisHit) => matchCaseNumber(cited)(hit) !== undefined;

describe('matchCaseNumber — every form a citer writes a stored number in (#136)', () => {
  // [form, the cites it makes of one stored value — none when the form does not apply to it]
  const FORMS: ReadonlyArray<[string, (value: string) => string[]]> = [
    ['as stored', (value) => [value]],
    ['without whitespace', (value) => [value.replace(/\s+/g, '')]],
    ['upper case', (value) => [value.toUpperCase()]],
    ['lower case', (value) => [value.toLowerCase()]],
    ['a trailing ";"', (value) => [`${value};`]],
    ['in quotes', (value) => [`"${value}"`]],
    ['"/" for "-"', (value) => [value.replaceAll('-', '/')]],
    ['"." for "/"', (value) => (value.includes(' - ') ? [] : [value.replaceAll('/', '.')])],
    [
      'spaced around its letters ("G 13/2025")',
      (value) =>
        /^\d*[A-Z][A-Za-z]*\d+\/\d+[a-z]?$/.test(value)
          ? [value.replace(/([A-Za-z]{1,5})(?=\d)/, ' $1 ').trim()]
          : [],
    ],
    [
      'without its register word',
      (value) => {
        const rest = /^[^\s/(),]+ ([^\s(),]+)$/.exec(value)?.[1];
        return rest !== undefined && /\d[a-z]?[/-]\d/.test(rest) ? [rest] : [];
      },
    ],
    [
      'each number it joins',
      (value) =>
        /[(,]| und | - [A-Z]+-?\d/.test(value)
          ? value
              .split(/[(),]| und | - /)
              .map((part) => part.trim())
              .filter((part) => part !== '')
          : [],
    ],
  ];

  it.each(FORMS)('%s', (_form, cite) => {
    const tried = CORPUS.flatMap((record) =>
      record.caseNumbers.flatMap((value) => cite(value).map((cited) => ({ cited, record }))),
    );
    expect(tried.length).toBeGreaterThan(10);
    expect(
      tried
        .filter(({ cited, record }) => !carries(cited, hitOf(record)))
        .map(({ cited, record }) => `${cited} on ${record.documentNumber}`),
    ).toEqual([]);
  });

  // Each mark RIS reads as a gap between two numbers.
  it.each([', ', '; ', ' = ', '=', ' : '])(
    'several numbers joined by "%s" on a record holding them all',
    (joint) => {
      const joined = CORPUS.filter(({ caseNumbers }) => caseNumbers.length > 1);
      expect(joined.length).toBeGreaterThan(10);
      for (const record of joined) {
        const cited = record.caseNumbers.slice(0, 2).join(joint);
        expect(carries(cited, hitOf(record)), cited).toBe(true);
      }
    },
  );

  it('matches two records only when they hold one number in common', () => {
    const pairs = CORPUS.flatMap(({ caseNumbers: [cited = ''], documentNumber }) => {
      const match = matchCaseNumber(cited);
      return CORPUS.filter(
        (other) => other.documentNumber !== documentNumber && match(hitOf(other)) !== undefined,
      ).map(({ caseNumbers }) => ({ caseNumbers, cited }));
    });
    // A decision text and its Rechtssatz, both sampled.
    expect(pairs).toContainEqual({ caseNumbers: ['Z18/19'], cited: 'Z18/19' });
    expect(pairs.filter(({ caseNumbers, cited }) => !caseNumbers.includes(cited))).toEqual([]);
  });
});

describe('matchCaseNumber — a stored number’s words in another order or joint (#136)', () => {
  // RIS finds each record under the cite: it matches the words, wherever they stand.
  it.each([
    ['1436056-1 W221', text('W221 1436056-1'), { rank: 0, role: 'decision' }],
    ['W221, 1436056-1', text('W221 1436056-1'), { rank: 0, role: 'decision' }],
    ['2026/03/0027 Ra', headnote('Ra 2026/03/0027'), { rank: 1, role: 'leads' }],
    ['4Ob28/01y 6Ob16/01y', headnote('4Ob28/01y', '6Ob16/01y'), { rank: 1, role: 'leads' }],
    [
      '4Ob179/02f 6Ob16/01y',
      headnote('4Ob28/01y', '6Ob16/01y', '4Ob179/02f'),
      { rank: 2, role: 'lists' },
    ],
  ])('"%s" on %o', (cited, hit, expected) => {
    expect(matchCaseNumber(cited)(hit)).toEqual({ ...expected, registerless: false });
  });

  it.each([
    // A word of the cite that belongs to no number it holds whole.
    ['Ra 2026/03/0027, Ro 2026/03/0027', text('Ra 2026/03/0027', 'Ro 2026/03/0016')],
    ['4Ob28/01y 6Ob99/01y', text('4Ob28/01y')],
    ['1436056-1 W222', text('W221 1436056-1')],
    ['StPO § 281', headnote('StPO § 281 Abs 1 Z 8')],
  ])('not "%s" on %o', (cited, hit) => {
    expect(carries(cited, hit)).toBe(false);
  });
});

describe('matchCaseNumber — what does not carry the cite (#136)', () => {
  it.each([
    // RIS finds each of these records under the word cited.
    ['W221', text('W221 1436056-1')],
    ['VII/19/98', text('201.659/0 - VII/19/98')],
    ['156', headnote('EO § 156')],
    // Part of a number, or more than it.
    ['W221 1436056', text('W221 1436056-1')],
    ['E3174/2026-9', text('E3174/2026 ua')],
    ['4Ob150/19', text('4Ob150/19s')],
    ['G 13/20*', text('G13/2025')],
    // Another register's number, and another decision's words put together.
    ['Ro 2026/03/0027', text('Ra 2026/03/0027')],
    ['Ro 2026/03/0027', text('Ra 2026/03/0027', 'Ro 2026/03/0016')],
    // One of two numbers, on a record holding the other alone.
    ['V56/2024, G99/2024', text('V56/2024')],
    ['V56/2024 und G99/2024', text('G99/2024')],
    // No number at all.
    ['!!!', text('E3174/2026')],
    ['! - VII/19/98', text('201.659/0 - VII/19/98')],
    ['', text('E3174/2026')],
    ['E3174/2026', text()],
  ])('"%s" on %o', (cited, hit) => {
    expect(carries(cited, hit)).toBe(false);
  });

  it('a record of another controller', () => {
    const hit = text('E3174/2026');
    const other = { ...hit, metadata: { ...hit.metadata, controller: 'Gemeinden' } } as RisHit;
    expect(carries('E3174/2026', hit)).toBe(true);
    expect(carries('E3174/2026', other)).toBe(false);
  });
});

describe('matchCaseNumber — rank and role (#136, #48)', () => {
  const role = (cited: string, hit: RisHit) => matchCaseNumber(cited)(hit);

  it.each([
    ['94/06/0004', text('94/06/0004'), { rank: 0, registerless: false, role: 'decision' }],
    ['94/06/0004', headnote('94/06/0004'), { rank: 1, registerless: false, role: 'leads' }],
    [
      '94/06/0004',
      headnote('95/06/0001', '94/06/0004'),
      { rank: 2, registerless: false, role: 'lists' },
    ],
    ['94/06/0004', text('AW 94/06/0004'), { rank: 3, registerless: true, role: 'decision' }],
    ['94/06/0004', headnote('AW 94/06/0004'), { rank: 4, registerless: true, role: 'leads' }],
    [
      '94/06/0004',
      headnote('95/06/0001', 'AW 94/06/0004'),
      { rank: 5, registerless: true, role: 'lists' },
    ],
    // One of several numbers cited together leads the headnote written for them all.
    [
      'V56/2024, G99/2024',
      headnote('G99/2024 (V56/2024-29)', 'V56/2024'),
      { rank: 1, registerless: false, role: 'leads' },
    ],
    // Spaced numbers behind the marks RIS reads as a gap: the spaces are the numbers' own.
    [
      '4 Ob 28/01y = 6 Ob 16/01y',
      headnote('4Ob28/01y', '6Ob16/01y', '4Ob179/02f'),
      { rank: 1, registerless: false, role: 'leads' },
    ],
    [
      'G 99/2024 : V 56/2024',
      text('V56/2024', 'G99/2024 (V56/2024-29)'),
      { rank: 0, registerless: false, role: 'decision' },
    ],
    // A number on both sides of a spaced dash is the headnote's first value.
    [
      'B2688/94',
      headnote('B1614/94 - B2688/94', 'B2472/94'),
      { rank: 1, registerless: false, role: 'leads' },
    ],
    [
      'I/138c/14',
      hitOf({
        caseNumbers: ['B-GBK I/138c/14'],
        court: 'gbk',
        documentNumber: 'G',
        documentType: null,
      }),
      { rank: 3, registerless: true, role: 'decision' },
    ],
    [
      '2020-0.239.485/FPÖ/UPTS',
      hitOf({
        caseNumbers: ['2020-0.229.212/FPÖ/UPTS und 2020-0.239.485/FPÖ/UPTS'],
        court: 'upts',
        documentNumber: 'U',
        documentType: null,
      }),
      { rank: 0, registerless: false, role: 'decision' },
    ],
  ])('"%s" on %o', (cited, hit, expected) => {
    expect(role(cited, hit)).toEqual(expected);
  });
});

describe('searchedCaseNumber — the number RIS is searched for (#136)', () => {
  it.each([
    ['E3174/2026 ua', 'E3174/2026'],
    ['E3174/2026ua', 'E3174/2026'],
    ['E3174/2026 ua.', 'E3174/2026'],
    ['E3174/2026 u.a', 'E3174/2026'],
    ['E3174/2026 u.a.', 'E3174/2026'],
    ['E3174/2026 u. a.', 'E3174/2026'],
    ['E3174/2026 uva', 'E3174/2026'],
    ['E3174/2026 u.v.a.', 'E3174/2026'],
    ['E3174/2026 U.A.', 'E3174/2026'],
    ['4 Ob 179/02f ua', '4 Ob 179/02f'],
    ['G94/2022 ua, V133/2022 u.a.', 'G94/2022, V133/2022'],
    ['G94/2022 ua und V133/2022 ua', 'G94/2022 und V133/2022'],
    ['G136/2025 ua (G136/2025-26 ua)', 'G136/2025 (G136/2025-26)'],
    // RIS finds nothing for a number ending in one of these four marks.
    ['E3174/2026.', 'E3174/2026'],
    ['E3174/2026 .', 'E3174/2026'],
    ['E3174/2026?', 'E3174/2026'],
    ['E3174/2026/', 'E3174/2026'],
    ['E3174/2026-', 'E3174/2026'],
    ['E3174/2026 u.a. .', 'E3174/2026'],
    ['...', ''],
  ])('"%s" → "%s"', (cited, searched) => {
    expect(searchedCaseNumber(cited)).toBe(searched);
  });

  it.each([
    'E3174/2026',
    '6Ob236/23h',
    // The VfGH's register for committees of inquiry.
    'UA1/2021',
    'UA 1/2021',
    'G5/2021, UA 1/2021',
    'G5/2021 und UA1/2021',
    'VGW-041/V/006/6213/2022',
    '2022-0.693.467/UPTS/Die Grünen',
    // RIS reads these as if the mark were not there.
    'Ro 2026/03/0016;',
    'E3174/2026,',
    '"E3174/2026"',
    '(E3174/2026)',
    'Ro 2026/03/0016*',
    'ua',
    '',
  ])('leaves "%s" as given', (cited) => {
    expect(searchedCaseNumber(cited)).toBe(cited);
  });
});

describe('matchCaseNumber — time on caller-sized cites (#136)', () => {
  const SIZES = [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 320_000];
  /** Bound on one cite matched against a 100-hit page at 320,000 characters. */
  const BOUND_MS = 150;
  const PAGE = [...CORPUS.slice(0, 99).map(hitOf), text('G1/2026')];

  /** Hits of the page that carry the cite, read as the lookup reads it. */
  const carriedBy = (cited: string) =>
    PAGE.map(matchCaseNumber(searchedCaseNumber(cited))).filter((match) => match !== undefined)
      .length;

  /** Thread-CPU milliseconds of matching the cite, averaged over at least 10 ms of calls. */
  function cpuMs(cited: string): number {
    const start = process.threadCpuUsage();
    let runs = 0;
    let ms = 0;
    do {
      carriedBy(cited);
      runs++;
      const { user, system } = process.threadCpuUsage(start);
      ms = (user + system) / 1_000;
    } while (ms < 10);
    return ms / runs;
  }

  // Every size must end with the stated count, so a size that turned fast by reading the cite
  // another way fails rather than passing.
  it.each<[string, (size: number) => string, number]>([
    ['a long digit run', (size) => `G1/2026${'1'.repeat(size)}`, 0],
    ['a whitespace run inside the number', (size) => `G${' '.repeat(size)}1/2026`, 1],
    ['a whitespace run before "u.a."', (size) => `G1/2026${' '.repeat(size)}u.a.`, 1],
    ['a whitespace run before "u.a.x"', (size) => `G1/2026${' '.repeat(size)}u.a.x`, 0],
    ['repeated "ua"', (size) => `G1/2026${' ua'.repeat(size / 3)}`, 0],
    ['a digit before every "u."', (size) => `G1/2026, ${'1 u. '.repeat(size / 5)}`, 0],
    ['one number repeated', (size) => `G1/2026${', G1/2026'.repeat(size / 9)}`, 1],
    [
      'as many numbers as fit',
      (size) => Array.from({ length: size / 10 }, (_, i) => `G${i + 1}/2026`).join(', '),
      0,
    ],
    ['repeated "und"', (size) => `G1/2026${' und '.repeat(size / 5)}`, 1],
    ['repeated spaced dashes', (size) => `G1/2026${' - '.repeat(size / 3)}`, 1],
    ['a Roman-numeral run after a spaced dash', (size) => `G1/2026 - ${'XV'.repeat(size / 2)}`, 1],
    ['repeated divisions', (size) => `G1/2026${' - VII/1'.repeat(size / 8)}`, 1],
    ['repeated opening parentheses', (size) => `G1/2026${'('.repeat(size)}`, 1],
    ['a punctuation run before the number', (size) => `${'!'.repeat(size)}G1/2026`, 1],
    ['a run of closing marks', (size) => `G1/2026${'.'.repeat(size)}`, 1],
    ['a run of marks before a letter', (size) => `G1/2026${' .'.repeat(size / 2)}x`, 0],
    ['punctuation between letters', (size) => `G1/2026${'.x'.repeat(size / 2)}`, 0],
    ['one long line ending in a break', (size) => `G1/2026${'§1 x'.repeat(size / 4)}\ny`, 0],
    ['line breaks throughout', (size) => `G1/2026${'  \r\n'.repeat(size / 4)}`, 1],
  ])(
    'stays linear on %s',
    (_shape, make, expected) => {
      for (const size of SIZES) {
        const cited = make(size);
        expect(carriedBy(cited), `${size} characters`).toBe(expected);
        expect(cpuMs(cited), `${size} characters`).toBeLessThan(BOUND_MS);
      }
      const [small, large] = [make(5_000), make(320_000)];
      // The least growth of five pairs, each timing both sizes back to back: a pause or a slower
      // core only ever adds to one of them.
      const growth = Math.min(...[0, 1, 2, 3, 4].map(() => cpuMs(large) / cpuMs(small)));
      expect(growth).toBeLessThan(256);
    },
    0,
  );
});
