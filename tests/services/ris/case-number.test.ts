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

import {
  matchCaseNumber,
  searchedCaseNumber,
  withoutCaseLabel,
  withoutSheetNumbers,
} from '@/services/ris/case-number.js';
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

it.each(['GZ ', 'GZ: ', 'gz.', 'GZ. '])('ignores the label %s on either side (#163)', (label) => {
  const number = '77/8-DOK/09';
  expect(matchCaseNumber(number)(text(label + number))?.rank).toBe(0);
  expect(matchCaseNumber(label + number)(text(number))?.rank).toBe(0);
  expect(carries(label + number, text('78/8-DOK/09'))).toBe(false);
});

describe('withoutCaseLabel — strips leading GZ label with optional leading whitespace', () => {
  it.each([
    ['GZ 2026-0.863.263', '2026-0.863.263'],
    ['GZ: 2026-0.863.263', '2026-0.863.263'],
    ['GZ. 2026-0.863.263', '2026-0.863.263'],
    ['GZ:2026-0.863.263', '2026-0.863.263'],
    ['gz.2026-0.863.263', '2026-0.863.263'],
    [' GZ 2026-0.863.263', '2026-0.863.263'],
    ['  \t GZ: 2026-0.863.263', '2026-0.863.263'],
    ['\n  gz.2026-0.863.263', '2026-0.863.263'],
    ['  GZ:2026-0.863.263', '2026-0.863.263'],
  ])('strips %j → %j', (input, expected) => {
    expect(withoutCaseLabel(input)).toBe(expected);
  });

  it.each([
    '2026-0.863.263',
    '  2026-0.863.263',
    'GZ',
    '  GZ',
    '  GZ ',
    '  GZ:',
    'GZ foo',
    '  GZ foo',
    '',
  ])('leaves %j byte-identical when no GZ-labelled number matches', (input) => {
    expect(withoutCaseLabel(input)).toBe(input);
  });
});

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

  it.each(CORPUS)(
    'matches $documentNumber to another record only when they hold one number in common',
    ({ caseNumbers: [cited = ''], documentNumber }) => {
      const match = matchCaseNumber(cited);
      const pairs = CORPUS.filter(
        (other) => other.documentNumber !== documentNumber && match(hitOf(other)) !== undefined,
      ).map(({ caseNumbers }) => ({ caseNumbers, cited }));
      // A decision text and its Rechtssatz, both sampled.
      if (cited === 'Z18/19') {
        expect(pairs).toContainEqual({ caseNumbers: ['Z18/19'], cited: 'Z18/19' });
      }
      expect(pairs.filter(({ caseNumbers, cited }) => !caseNumbers.includes(cited))).toEqual([]);
    },
  );
});

describe('matchCaseNumber — each number a stored value joins (#148)', () => {
  // [stored value, the numbers it writes]: every joint RIS stores, as of 2026-12-15.
  it.each<[string, string[]]>([
    ['LVwG-2025/49/1817-1 bis LVwG-2025/49/1828-1', ['LVwG-2025/49/1817-1', 'LVwG-2025/49/1828-1']],
    ['LVwG-2024/32/1142-1 bis 1149-1', ['LVwG-2024/32/1142-1']],
    ['KLVwG-1437/29/2023 bis KLVwG-1832/29/2023', ['KLVwG-1437/29/2023', 'KLVwG-1832/29/2023']],
    ['LVwG-7/505 bis 509/10-2016', ['LVwG-7/505', '509/10-2016']],
    ['B2-170/96 bis B2-184/96', ['B2-170/96', 'B2-184/96']],
    ['2003/K12/002 bis 004-2', ['2003/K12/002', '004-2']],
    ['VKS-3664/06 bis VKS-3675/06', ['VKS-3664/06', 'VKS-3675/06']],
    ['VKS-6080/07 und VKS-6082/07 bis VKS-6086/07', ['VKS-6080/07', 'VKS-6082/07', 'VKS-6086/07']],
    ['LVwG-3/310 u 311/13-2016', ['LVwG-3/310', '311/13-2016']],
    ['4Ob513/93 (4Ob514/93) u 5Ob571/93', ['4Ob513/93', '4Ob514/93', '5Ob571/93']],
    // Joined by a space, with or without the next number's dash or slash.
    ['4/26-1/1996 20/229-1/1996', ['4/26-1/1996', '20/229-1/1996']],
    ['01069/7-DK/14 01072/7-DK/15', ['01069/7-DK/14', '01072/7-DK/15']],
    ['VKS-7150/09 VKS-7151/09 und VKS-7152/09', ['VKS-7150/09', 'VKS-7151/09', 'VKS-7152/09']],
    ['VKS-2012/07 VKS-2473/07 bis VKS-2476/07', ['VKS-2012/07', 'VKS-2473/07', 'VKS-2476/07']],
    ['3Ob578/77 (3Ob579/77 -3Ob584/77)', ['3Ob578/77', '3Ob579/77', '3Ob584/77']],
    ['7Ob516/77 /7Ob517/77)', ['7Ob516/77', '7Ob517/77']],
    [
      'G386/2018, V78/2018 ua (G386/2018-12 V78-80/2018-12)',
      ['G386/2018', 'V78/2018', 'G386/2018-12', 'V78-80/2018-12'],
    ],
    // A spaced register belongs to the number after it.
    ['US 2A/2005/13-11 US 2A/2005/13-9', ['US 2A/2005/13-11', 'US 2A/2005/13-9', '2A/2005/13-9']],
    ['3 Ob 579/77 3 Ob 584/77', ['3 Ob 579/77', '3Ob584/77']],
    // Words after the last number are no part of it.
    [
      'US 2A/2005/13-11;US 2A/2005/13-9 ursprünglicher Bescheid;',
      ['US 2A/2005/13-11', 'US 2A/2005/13-9', '2A/2005/13-9'],
    ],
    ['LVwG-AV-1194/001-2021 E', ['LVwG-AV-1194/001-2021']],
  ])('"%s"', (stored, numbers) => {
    for (const cited of [stored, stored.toUpperCase(), ...numbers]) {
      expect(matchCaseNumber(cited)(text(stored))?.role, cited).toBe('decision');
    }
  });

  it.each(['3Ob578/77 (3Ob579/77 -3Ob584/77)', '4/26-1/1996 20/229-1/1996'])(
    '"%s" cited whole without its spaces',
    (stored) => {
      expect(carries(stored.replaceAll(' ', ''), text(stored))).toBe(true);
    },
  );

  // The VfGH filed asylum cases under the register "U", which citers set off with a space.
  it.each([
    'U 525/09 ua, U 429/10',
    'U 525/09; U 1850/10',
    'U 525/09 & U 429/10',
    'u 525/09, u 429/10',
    'U 525/09 U 429/10',
    'U 525/09 u U 429/10',
  ])('"%s", its register "U" no joint', (cited) => {
    expect(carries(cited, headnote('U525/09 ua - U429/10', 'U1850/10'))).toBe(true);
  });

  it('a headnote leads with each number its first value joins', () => {
    const hit = headnote('3Ob578/77 (3Ob579/77 -3Ob584/77)', '1Ob755/77 (1Ob756/77)');
    expect(matchCaseNumber('3Ob584/77')(hit)).toEqual({
      rank: 1,
      registerless: false,
      role: 'leads',
    });
    expect(matchCaseNumber('1Ob756/77')(hit)?.role).toBe('lists');
  });

  it.each([
    // Within the range, but written nowhere in it.
    ['LVwG-2025/49/1820-1', 'LVwG-2025/49/1817-1 bis LVwG-2025/49/1828-1'],
    // The end of the range without the start of its number: RIS finds nothing for it whole.
    ['LVwG-2024/32/1149-1', 'LVwG-2024/32/1142-1 bis 1149-1'],
    // One number, its spaces and dashes its own.
    ['95/8', '95/8 -DOK/05'],
    ['357/9/2004', 'KUVS –357/9'],
    ['VII/19/98', '201.659/0 - VII/19/98'],
    ['DK IV/2019', 'S 1 -DK IV/2019'],
    // Two numbers cited together, on a record joining one of them with another.
    ['VKS-3664/06 VKS-3700/06', 'VKS-3664/06 bis VKS-3675/06'],
    ['bis', 'VKS-3664/06 bis VKS-3675/06'],
  ])('not "%s" on "%s"', (cited, stored) => {
    expect(carries(cited, text(stored))).toBe(false);
  });

  it.each([
    ['95/8-DOK/05', '95/8 -DOK/05'],
    ['KUVS-854/5/93', 'KUVS- 854/5/93'],
    ['KUVS-357/9/2004', 'KUVS –357/9/2004'],
    ['S 1-DK IV/2019', 'S 1 -DK IV/2019'],
    ['LVwG-2023/41/1960-6', 'LVwG- 2023/41/1960-6'],
    ['201.659/0', '201.659/0 - VII/19/98'],
  ])('"%s" on "%s", one number with a space or dash of its own', (cited, stored) => {
    expect(matchCaseNumber(cited)(text(stored))).toEqual({
      rank: 0,
      registerless: false,
      role: 'decision',
    });
  });

  // A line break in the source leaves a space beside a mark, and each side reads as a number.
  it.each([
    ['VGW-001/010/ 24511/2014', 'VGW-001/010/24511/2014', 0],
    ['VGW-001/010 /24511/2014', 'VGW-001/010/24511/2014', 0],
    ['E 029/09/ 2014.011/002', 'E 029/09/2014.011/002', 0],
    ['US 4B/2007/ 6-7', 'US 4B/2007/6-7', 0],
    ['4B/2007/ 6-7', 'US 4B/2007/6-7', 3],
    ['02/13/ 111/97', '02/13/111/97', 0],
    ['17F-13/ 03-11', '17F-13/03-11', 0],
    ['205.857/0-II/ 28/98', '205.857/0-II/28/98', 0],
    ['LVwG-2025/49/ 1817-1', 'LVwG-2025/49/1817-1 bis LVwG-2025/49/1828-1', 0],
    ['17N-22/ 04-34, 17N-23/04-34', '17N-22/04-34, 17N-23/04-34', 0],
  ])('"%s" on "%s", one number broken by a space', (cited, stored, rank) => {
    expect(matchCaseNumber(cited)(text(stored))?.rank).toBe(rank);
  });

  it('a headnote leads with a number the cite breaks by a space', () => {
    const match = matchCaseNumber('US 4B/2007/ 6-7');
    expect(match(headnote('US 4B/2007/6-7', 'US 3B/2007/7-8'))?.role).toBe('leads');
    expect(match(headnote('US 3B/2007/7-8', 'US 4B/2007/6-7'))?.role).toBe('lists');
  });

  it.each([
    ['VGW-001/010/ 24511/2014', 'VGW-001/010/24512/2014'],
    ['VGW-001/010/ 24511/2014', '24511/2014'],
    ['17N-22/ 04-34, 17N-23/04-34', '17N-22/04-34'],
  ])('not "%s" on "%s", another number or a part of it', (cited, stored) => {
    expect(carries(cited, text(stored))).toBe(false);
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

describe('withoutSheetNumbers — the number before its sheet number (#145)', () => {
  it.each<[string, string, string[]]>([
    ['Ra 2026/03/0027-5', 'Ra 2026/03/0027', ['-5']],
    ['2026/03/0027-12', '2026/03/0027', ['-12']],
    // As the BVwG and the AsylGH print it in their decisions.
    ['W221 1436056-1/5E', 'W221 1436056-1', ['/5E']],
    ['W221 1436056-1/23e', 'W221 1436056-1', ['/23e']],
    ['W221 1436056-1/15Z', 'W221 1436056-1', ['/15Z']],
    ['W221 1436056-1/ 5E', 'W221 1436056-1', ['/5E']],
    ['W221 1436056-1 / 5E', 'W221 1436056-1', ['/5E']],
    ['E7 401034-1/2008-7E', 'E7 401034-1/2008', ['-7E']],
    ['E3174/2026–9', 'E3174/2026', ['–9']],
    ['Ra 2026/03/0027 - 5', 'Ra 2026/03/0027', ['-5']],
    ['2025-0.934.677-3', '2025-0.934.677', ['-3']],
    // Two digits behind a slash, after a number that has its year, or a BVwG number, which has none.
    ['Ra 2026/03/0027/12', 'Ra 2026/03/0027', ['/12']],
    ['W221 1436056-1/12', 'W221 1436056-1', ['/12']],
    ['6 Ob 236/23h-7', '6 Ob 236/23h', ['-7']],
    // Each number of a joined cite.
    ['G 287/2022-16, G 288/2022-14', 'G 287/2022, G 288/2022', ['-16', '-14']],
    ['G 287/2022-16 und G 288/2022', 'G 287/2022 und G 288/2022', ['-16']],
    ['G287/2022-16 (G288/2022-14)', 'G287/2022 (G288/2022)', ['-16', '-14']],
    // Only the last part is one.
    ['LVwG-2022/29/3292-4', 'LVwG-2022/29/3292', ['-4']],
    ['Ra 2026/03/0027-5-6', 'Ra 2026/03/0027-5', ['-6']],
  ])('"%s" → "%s"', (cited, number, sheets) => {
    expect(withoutSheetNumbers(cited)).toEqual({ number, sheets });
  });

  it.each([
    // What is left would be no number by itself.
    'W221 1436056-1',
    'W221 1436056-9',
    '1436056-1',
    'E3174/2026',
    'G 13/2025',
    '6Ob236/23h',
    'VKS-3664/06',
    'KI-2/05',
    // A year, or a number of more than three digits.
    'Ra 2026/03/0027',
    '4/26-1/1996',
    'E7 401034-1/2008',
    'LVwG-2025/49/1817',
    // A two-digit year.
    'B2-170/96',
    '30.7-26/99',
    '205.857/0-II/28/98',
    '136/19-DOK/96',
    '01091/8-DK/17',
    '4Ob536/75 (4Ob537/75-4Ob539/75)',
    // A spaced dash between two numbers.
    '4 Ob 28/01y - 6 Ob 16/01y',
    '3 Ob 579/77 -3 Ob 584/77',
    'B1614/94 - B2688/94',
    // Padded with zeros, as Burgenland's numbers end: no sheet number is.
    'E 301/18/2026.019/006',
    // Nothing after the mark, or no mark.
    'Ra 2026/03/0027-',
    'Ra 2026/03/0027 5',
    'Ra 2026/03/0027-5EV',
    'Ra 2026/03/0027-FPÖ',
    'W221',
    '-5',
    '',
  ])('leaves "%s" alone', (cited) => {
    expect(withoutSheetNumbers(cited)).toBeUndefined();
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

  /** Thread-CPU milliseconds of reading the cite, averaged over at least 10 ms of calls. */
  function cpuMs(cited: string, read: (cited: string) => unknown): number {
    const start = process.threadCpuUsage();
    let runs = 0;
    let ms = 0;
    do {
      read(cited);
      runs++;
      const { user, system } = process.threadCpuUsage(start);
      ms = (user + system) / 1_000;
    } while (ms < 10);
    return ms / runs;
  }

  /**
   * Every size must end with the stated count, so a size that turned fast by reading the cite
   * another way fails rather than passing.
   */
  function expectLinear(
    make: (size: number) => string,
    read: (cited: string) => number,
    expected: number | ((size: number) => number),
  ): void {
    for (const size of SIZES) {
      const cited = make(size);
      const count = typeof expected === 'number' ? expected : expected(size);
      expect(read(cited), `${size} characters`).toBe(count);
      expect(cpuMs(cited, read), `${size} characters`).toBeLessThan(BOUND_MS);
    }
    const [small, large] = [make(5_000), make(320_000)];
    // The least growth of five pairs, each timing both sizes back to back: a pause or a slower
    // core only ever adds to one of them.
    const growth = Math.min(...[0, 1, 2, 3, 4].map(() => cpuMs(large, read) / cpuMs(small, read)));
    expect(growth).toBeLessThan(256);
  }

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
    ['repeated "bis"', (size) => `G1/2026${' bis '.repeat(size / 5)}`, 1],
    ['repeated "u"', (size) => `G1/2026${' u '.repeat(size / 3)}`, 1],
    ['one number repeated at every space', (size) => `G1/2026${' G1/2026'.repeat(size / 8)}`, 1],
    ['words without digits after the number', (size) => `G1/2026${' x'.repeat(size / 2)}`, 0],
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
  ])('stays linear on %s', (_shape, make, expected) => expectLinear(make, carriedBy, expected), 0);

  // [shape, the cite at a size, how many sheet numbers it carries]
  it.each<[string, (size: number) => string, (size: number) => number]>([
    ['a long digit run', (size) => `G1/2026-${'1'.repeat(size)}`, () => 0],
    ['a run of dashes', (size) => `G1/2026${'-'.repeat(size)}5`, () => 1],
    ['a run of spaced dashes', (size) => `G1/2026${' - '.repeat(size / 3)}5`, () => 0],
    ['a dash before every digit', (size) => `G1/2026${'-5'.repeat(size / 2)}`, () => 1],
    ['a whitespace run before the sheet', (size) => `G1/2026-${' '.repeat(size)}5`, () => 1],
    ['as many sheets as fit', (size) => 'G1/2026-5 '.repeat(size / 10), (size) => size / 10],
    ['one long line ending in a break', (size) => `${'§1-5x'.repeat(size / 5)}\ny`, () => 1],
    ['line breaks throughout', (size) => `G1/2026-5${'  \r\n'.repeat(size / 4)}`, () => 1],
  ])(
    'reads sheet numbers in linear time on %s',
    (_shape, make, expected) =>
      expectLinear(make, (cited) => withoutSheetNumbers(cited)?.sheets.length ?? 0, expected),
    0,
  );

  it.each<[string, (size: number) => string, number]>([
    ['leading spaces before GZ', (size) => `${' '.repeat(size)}GZ 2026-0.863.263`, 14],
    ['spaces after GZ:', (size) => `  GZ:${' '.repeat(size)}2026-0.863.263`, 14],
    ['leading spaces before GZ without digits', (size) => `${' '.repeat(size)}GZ`, 2],
    ['one long line ending in a break', (size) => `${'§1 x'.repeat(size / 4)}\ny`, 2],
    ['line breaks throughout', (size) => `${'  \r\n'.repeat(size / 4)}GZ 2026-0.863.263`, 14],
  ])(
    'strips GZ labels in linear time on %s',
    (_shape, make, expected) =>
      expectLinear(
        make,
        (cited) => (withoutCaseLabel(cited) === '2026-0.863.263' ? 14 : 2),
        expected,
      ),
    0,
  );
});
