/**
 * @fileoverview Reading the parts of a provision a cite names (#178, #179): the spelled-out form
 * written short, and where each sub-provision stands. ris_lookup_citation's suite covers what each
 * form resolves to. Fully offline.
 * @module tests/services/ris/sub-provisions.test
 */

import { describe, expect, it } from 'vitest';

import { readSpelledOut, subProvisionSpans } from '@/services/ris/sub-provisions.js';

describe('readSpelledOut (#179)', () => {
  it.each([
    ['Paragraph 61, Absatz 2, FPG', '§ 61 Absatz 2 FPG'],
    ['Artikel 130, Absatz eins, Ziffer 2 a, B-VG', 'Artikel 130 Absatz 1 Ziffer 2a B-VG'],
    ['Paragraphen 328 f, f, BVergG 2006', '§§ 328 ff BVergG 2006'],
    ['Paragraph 2, Litera a, Sub-Litera, a, a, BVergG', '§ 2 Litera a Sub-Litera aa BVergG'],
    ['Paragraph 1300, eins, Satz ABGB', '§ 1300 1. Satz ABGB'],
    ['§ 44Abs. 1 BDG 1979', '§ 44 Abs. 1 BDG 1979'],
    // A comma that lists stays, a doubled one as one.
    ['Artikel 4, Ziffer eins,, Ziffer 2, DSGVO', 'Artikel 4 Ziffer 1, Ziffer 2 DSGVO'],
    ['§ 58 Abs 1 Z 4, Abs 3, AsylG 2005', '§ 58 Abs 1 Z 4, Abs 3 AsylG 2005'],
    ['Paragraph 6, Absatz eins, Artikel 7, Absatz 2, X', '§ 6 Absatz 1, Artikel 7 Absatz 2 X'],
    ['Paragraph 2, Litera a, c-e, DSG', '§ 2 Litera a, c-e DSG'],
    // A noun with its own number after it takes none from before the comma.
    ['§ 6 Abs. 1 und 2, UAbs. 1 DSG', '§ 6 Abs. 1 und 2 UAbs. 1 DSG'],
    ['GGG Artikel 5 Paragraph eins, Absatz 2', 'GGG Artikel 5 § 1 Absatz 2'],
    // Only the first norm is read; a later one is looked up as its own citation.
    ['ZPO § 1, Absatz eins. ZPO § 2, Absatz eins', 'ZPO § 1 Absatz 1. ZPO § 2, Absatz eins'],
  ])('%j → %j', (cite, short) => {
    expect(readSpelledOut(cite)).toBe(short);
  });

  it.each([
    '§ 6 Abs 1 Z 2 lit a DSG',
    '§§ 5, 6, 19ff CGW',
    '§ 5,6 Abs 1,2 DSG',
    'DSG §1, §24',
    'DSG §4Abs1(2)litb',
    'DSG §1, VStG',
    '§ 2 lit. a, c-e DSG',
    '§ 2 lit. a, b–d DSG',
    'B-VG Art7 Abs1, StGB §2, Abs1',
    'DSG Art2 iVm §6Abs1, Z2',
    'ASVG §609 Abs19, §615 Abs1 Z4, jeweils idF BGBl I 1/2020',
    'Beförderung von Calciumcarbid, Klasse 4.3, Ziffer 17b § 1',
    'eins, zwei, drei',
    'ABGB',
    '',
  ])('leaves %j as written', (cite) => {
    expect(readSpelledOut(cite)).toBe(cite);
  });
});

describe('subProvisionSpans (#178)', () => {
  it.each<[string, string[]]>([
    ['ZPO §1 Abs1. UAbs. 1. ZPO §2', ['Abs1', 'UAbs. 1']],
    ['ZPO §1 Abs1. 1., 2. und 5. Fall. ZPO §2', ['Abs1', '1., 2. und 5. Fall']],
    ['ZPO §1 Abs1 1. UAbs. 1. COVID-19-JuBG §1', ['Abs1', '1. UAbs']],
    ['§ 1 1. HS.-2. HS. DSG', ['1. HS', '2. HS']],
    ['§ 1 Abs1aZ2 Buchst. f DSG', ['Abs1', 'Z2', 'Buchst. f']],
    // The number of a § or Artikel is no ordinal of the noun after it.
    ['ZPO §1. Satz 2', ['Satz 2']],
    ['1., 2. und 3. COVID-19-JuBG', []],
    ['HS-QSG §1', []],
  ])('finds the sub-provisions of %j', (cite, found) => {
    expect(subProvisionSpans(cite).map(({ start, end }) => cite.slice(start, end))).toEqual(found);
  });
});
