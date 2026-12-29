/**
 * @fileoverview Reading the parts of a provision a cite names (#178, #179): the spelled-out form
 * written short, and where each sub-provision stands. ris_lookup_citation's suite covers what each
 * form resolves to. Fully offline.
 * @module tests/services/ris/sub-provisions.test
 */

import { describe, expect, it } from 'vitest';

import { readSpelledOut, romanToArabic, subProvisionSpans } from '@/services/ris/sub-provisions.js';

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

describe('trailing ")" on sub-provisions (#186)', () => {
  it.each<[string, string[]]>([
    ['Art. 6 Abs. 1 lit. a) DSGVO', ['Abs. 1', 'lit. a)']],
    ['§ 2 Z 1 lit a) GGG', ['Z 1', 'lit a)']],
    ['§ 2 Z 16 lit. a) sublit. aa) BVergG 2018', ['Z 16', 'lit. a)', 'sublit. aa)']],
    ['Art. 6 Abs. 1 Buchst. a) DSGVO', ['Abs. 1', 'Buchst. a)']],
    ['§ 2 Z 1) GGG', ['Z 1)']],
    ['§ 6 Abs 1) DSG', ['Abs 1)']],
    ['GGG §2 Z1 lit a). GGG §3', ['Z1', 'lit a)']],
    // Bare letter + ")" without a keyword is never a sub-provision.
    ['§ 2 a) GGG', []],
  ])('subProvisionSpans finds %j', (cite, found) => {
    expect(subProvisionSpans(cite).map(({ start, end }) => cite.slice(start, end))).toEqual(found);
  });

  it.each([
    ['Paragraph 2, Ziffer 1, Litera a), GGG', '§ 2 Ziffer 1 Litera a) GGG'],
    ['§ 2 Z 1, lit. a), sublit. aa), GGG', '§ 2 Z 1 lit. a) sublit. aa) GGG'],
    ['Paragraph 6, Absatz 2 a), DSG', '§ 6 Absatz 2a) DSG'],
    ['Paragraph 2, Litera a), b), DSG', '§ 2 Litera a), b) DSG'],
  ])('readSpelledOut: %j → %j', (cite, short) => {
    expect(readSpelledOut(cite)).toBe(short);
  });
});

describe('Abschnitt / Abschn. / Abschn sub-provisions (#191)', () => {
  it.each<[string, string[]]>([
    ['Art. 1 Abschnitt A Z 2 GFK', ['Abschnitt A', 'Z 2']],
    ['Art. 1 Abschn. A Z 2 GFK', ['Abschn. A', 'Z 2']],
    ['Art. 1 Abschn A Z 2 GFK', ['Abschn A', 'Z 2']],
    ['Art. 1 AbschnA Z 2 GFK', ['AbschnA', 'Z 2']],
    ['FlKonv Art1 Abschn. A Z2. AsylG 2005 §3', ['Abschn. A', 'Z2']],
    ['§ 1 Abschnitt 2 ABGB', ['Abschnitt 2']],
    ['Art. 1 Abschnitt II B-VG', ['Abschnitt II']],
    ['Art. 1 Abschnitt A) Z 2) GFK', ['Abschnitt A)', 'Z 2)']],
    // Negative controls: words and law titles carrying Abschnitt/Abschn stay untouched.
    ['§ 1 Abschnittsbevollmächtigter', []],
    ['Laichschonstätte Abschnitt der Traisen im Gemeindegebiet Türnitz', []],
    ['Staatsgrenze Österreich - Slowenien (Grenzabschn. II, IV bis VII u.a)', []],
  ])('subProvisionSpans finds %j', (cite, found) => {
    expect(subProvisionSpans(cite).map(({ start, end }) => cite.slice(start, end))).toEqual(found);
  });

  it.each([
    ['Artikel 1, Abschnitt A, Ziffer 2, GFK', 'Artikel 1 Abschnitt A Ziffer 2 GFK'],
    ['Artikel 1, Absatz 1, Abschnitt A, GFK', 'Artikel 1 Absatz 1 Abschnitt A GFK'],
    ['Artikel 1, Abschnitt eins, B-VG', 'Artikel 1 Abschnitt 1 B-VG'],
    ['FlKonv Art1 AbschnA Z2', 'FlKonv Art1 AbschnA Z2'],
    ['§ 1 Abschnittsbevollmächtigter', '§ 1 Abschnittsbevollmächtigter'],
  ])('readSpelledOut: %j → %j', (cite, short) => {
    expect(readSpelledOut(cite)).toBe(short);
  });
});

describe('canonical uppercase Roman numerals (#183)', () => {
  it.each([
    ['I', '1'],
    ['III', '3'],
    ['IV', '4'],
    ['V', '5'],
    ['IX', '9'],
    ['XIIIa', '13a'],
    ['XVII', '17'],
    ['XLII', '42'],
    ['XCIV', '94'],
    ['CDXLIV', '444'],
    ['CMXCIX', '999'],
    ['MMMCMXCIX', '3999'],
    ['Ia', '1a'],
  ])('romanToArabic(%j) → %j', (roman, arabic) => {
    expect(romanToArabic(roman)).toBe(arabic);
  });

  it.each([
    '',
    'iv',
    'i',
    'xlii',
    'IIII',
    'VV',
    'VX',
    'IM',
    'IL',
    'IC',
    'ID',
    'XD',
    'XM',
    'IIX',
    'IVV',
    'MMMM',
    'XIIIab',
    'XIIIA',
    '42',
    'A',
  ])('romanToArabic rejects %j', (bad) => {
    expect(romanToArabic(bad)).toBeUndefined();
  });

  it.each<[string, string[]]>([
    ['EGZPO Art. XLII Abs. 1. UAbs. 1', ['Abs. 1', 'UAbs. 1']],
    ['Art. XIIIa Abs. 2 EGZPO', ['Abs. 2']],
  ])('subProvisionSpans handles Roman Artikel in %j', (cite, found) => {
    expect(subProvisionSpans(cite).map(({ start, end }) => cite.slice(start, end))).toEqual(found);
  });

  it.each([
    ['Artikel XLII, Absatz eins, EGZPO', 'Artikel XLII Absatz 1 EGZPO'],
    ['Artikel XIIIa, Absatz 2, EGZPO', 'Artikel XIIIa Absatz 2 EGZPO'],
    ['Artikel V, Paragraph eins, GGG', 'Artikel V, § 1 GGG'],
    ['B-VG ArtVII Abs1, StGB §2, Abs1', 'B-VG ArtVII Abs1, StGB §2, Abs1'],
    // Comma-separated Roman Artikel lists keep their listing commas (#183 fix-round).
    ['Art. I, II EGVG', 'Art. I, II EGVG'],
    ['Art. I, II, III EGVG', 'Art. I, II, III EGVG'],
    ['Art. II, IV EGJN', 'Art. II, IV EGJN'],
    ['Artikel I, II, III EGVG', 'Artikel I, II, III EGVG'],
    ['Art. XIII, XIIIa EGZPO', 'Art. XIII, XIIIa EGZPO'],
    ['Art. I, II, III', 'Art. I, II, III'],
    ['Art. I und II EGVG', 'Art. I und II EGVG'],
    ['Art. I, II, III, EGVG', 'Art. I, II, III EGVG'],
    ['Art. I Abs. 1, II EGVG', 'Art. I Abs. 1, II EGVG'],
    // Negative controls: non-Roman laws, hyphenated laws, non-Artikel lists, lowercase/invalid Roman.
    ['Art. I, B-VG', 'Art. I B-VG'],
    ['Art. 1, I-Law', 'Art. 1 I-Law'],
    ['Art. I, I-Law', 'Art. I I-Law'],
    ['§ 1, M', '§ 1 M'],
    ['§ 1, V', '§ 1 V'],
    ['Art. i, ii EGVG', 'Art. i, ii EGVG'],
    ['Art. I, IC EGVG', 'Art. I IC EGVG'],
    ['Art. I, IIII EGVG', 'Art. I IIII EGVG'],
  ])('readSpelledOut handles Roman Artikel: %j → %j', (cite, short) => {
    expect(readSpelledOut(cite)).toBe(short);
  });
});
