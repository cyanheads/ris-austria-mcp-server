/**
 * @fileoverview The reading of a shortened law name and the check that a hit is the law it names,
 * tabled once at their own seam (#141). The names are the 307 the sampled case-law `Normen` cite
 * for a federal or state law RIS consolidates, and the laws are RIS's own records as in force on
 * 2026-12-15: 188 names must reach their law, 43 whose title search returns only another law must
 * reach none, and 76 resolve without the spelled-out search and must reach no other law if they
 * got there. The tool test proves the wiring, the request count, and the texts. Fully offline.
 * @module tests/services/ris/law-title.test
 */

import { describe, expect, it } from 'vitest';

import {
  comparableLawName,
  lawNameStanding,
  matchesLawPair,
  matchShortLawName,
  normalizeGenitiveLawTitle,
  originalGazetteYear,
  pairAbbreviationCompatible,
  pairCompatible,
  readLawPair,
  readShortLawName,
  withYear,
} from '@/services/ris/law-title.js';
import type { RisStateCode } from '@/services/ris/request-builder.js';

const AS_OF = '2026-12-15';

it('leaves the identity of a paired title open in the single-name comparison', () => {
  const law = { shortTitle: 'Verwaltungsgerichtsverfahrensgesetz', abbreviation: 'VwGVG' };
  expect(lawNameStanding('Verwaltungsgerichtsverfahrensgesetz (VwGVG)', law)).toBe('open');
  expect(lawNameStanding('Verwaltungsgerichtsverfahrensgesetz (DSG)', law)).toBe('open');
});

describe('law title with a parenthesized abbreviation (#198, #199)', () => {
  it.each([
    ['Verwaltungsgerichtsverfahrensgesetz', 'VwGVG'],
    ['Bauordnung für Wien', 'BO für Wien'],
    ['Abgabe von land- und forstwirtschaftlichen Betrieben', 'AbglufBG'],
    ['Fleischuntersuchungsgebühren', 'WrFlUGV'],
    ['BekenntnisgemeinschaftenG', 'BekGG'],
    ['Fonds zur Unterstützung', 'AÖF-G'],
    ['2. COVID-19-Justiz-Begleitgesetz', '2. COVID-19-JuBG'],
    ['Kärntner Agrarbehördegesetz', 'K-ABG'],
    ['Einkommensteuergesetz 1988', 'EStG 1988'],
    ['Konvention zum Schutze der Menschenrechte und Grundfreiheiten', 'emrk'],
    ['Europäische Menschenrechtskonvention (Protokoll Nr. 4)', 'EMRK'],
  ])('keeps %s and %s intact', (title, abbreviation) => {
    expect(readLawPair(`${title} ( ${abbreviation} )`)).toEqual({ title, abbreviation });
  });

  it.each([
    'Das ist keine Norm (ABC)',
    'Das ist nur Prosa (VwGVG)',
    '6 Ob 56/21k (22.1.2022)',
    'Verordnung (EU)',
    'Verordnung (EG) 178/2002',
    'Europäische Menschenrechtskonvention (Zusatzprotokoll)',
    'Europäische Menschenrechtskonvention (Protokoll Nr. 4)',
    'Datenschutzgesetz ((DSG))',
    'Datenschutzgesetz ( )',
    'Datenschutzgesetz (DSG) 2000',
  ])('does not treat %s as a pair', (name) => {
    expect(readLawPair(name)).toBeUndefined();
  });

  const title = 'Konvention zum Schutze der Menschenrechte und Grundfreiheiten';
  const pair = { title, abbreviation: 'EMRK' };
  const record = {
    shortTitle: 'Europäische Menschenrechtskonvention',
    title: `(Übersetzung)\n${title.toUpperCase()}\nStF: BGBl. Nr. 210/1958`,
    abbreviation: 'EMRK',
  };

  it('compares the complete title, keeping protocol names and years', () => {
    expect(matchesLawPair(pair, record)).toBe(true);
    expect(matchesLawPair(pair, { ...record, title: `Zusatzprotokoll zur ${title}` })).toBe(false);
    expect(matchesLawPair(pair, { ...record, title: `${title}\nZusatzprotokoll` })).toBe(false);
    expect(matchesLawPair(pair, { ...record, title: `${title} 1998` })).toBe(false);
    expect(matchesLawPair(pair, { ...record, abbreviation: 'DSG' })).toBe(false);
    expect(matchesLawPair(pair, { title })).toBe(false);
    expect(matchesLawPair(pair, { abbreviation: 'EMRK' })).toBe(false);
  });

  it('compares a title without its own official short name on § 0', () => {
    const title = 'Bundesgesetz über das Verfahren der Verwaltungsgerichte';
    expect(
      matchesLawPair(
        { title, abbreviation: 'VwGVG' },
        {
          title: `${title} (Verwaltungsgerichtsverfahrensgesetz – VwGVG)\nStF.: BGBl. I Nr. 33/2013`,
          shortTitle: 'Verwaltungsgerichtsverfahrensgesetz',
          abbreviation: 'VwGVG',
        },
      ),
    ).toBe(true);
  });

  it('recognizes only a filed abbreviation appended to a title', () => {
    const pair = { title: 'Kärntner Agrarbehördegesetz', abbreviation: 'K-ABG' };
    expect(
      matchesLawPair(pair, {
        shortTitle: 'Kärntner Agrarbehördegesetz – K-ABG',
        abbreviation: 'K-ABG',
      }),
    ).toBe(true);
    expect(
      matchesLawPair(pair, {
        shortTitle: 'Kärntner Agrarbehördegesetz – K-XYZG',
        abbreviation: 'K-ABG',
      }),
    ).toBe(false);
  });

  it('allows an omitted year but requires every supplied year on the same law', () => {
    const law = { shortTitle: 'Einkommensteuergesetz 1988', abbreviation: 'EStG 1988' };
    expect(matchesLawPair({ title: law.shortTitle, abbreviation: 'EStG' }, law)).toBe(true);
    expect(matchesLawPair({ title: law.shortTitle, abbreviation: 'EStG 2000' }, law)).toBe(false);
    expect(matchesLawPair({ title: 'Einkommensteuergesetz 2000', abbreviation: 'EStG' }, law)).toBe(
      false,
    );
  });

  it.each([
    'EnergieabgabenvergütungsG (Art62 StrukturanpassungsG)',
    'Energieabgabenvergütungsgesetz (Art. 62 StrukturanpassungsG)',
    'EnergieabgabenvergütungsG (Art 62 StrukturanpassungsG)',
    'Datenschutzgesetz (Artikel 3 DSG-Novelle)',
    'Datenschutzgesetz (Art. II StrukturanpassungsG)',
    'Datenschutzgesetz (StrukturanpassungsG Art. 62)',
    'Datenschutzgesetz (Paragraph 5 DSG-Novelle)',
    'Datenschutzgesetz (Paragraf 5 DSG-Novelle)',
    'Datenschutzgesetz (Anlage 1 DSG)',
    'Datenschutzgesetz (Anl. 1 DSG)',
    'Datenschutzgesetz (Anlage A DSG)',
    'Datenschutzgesetz (Abs. 1 DSG)',
    'Datenschutzgesetz (Abs. 1a DSG)',
    'Datenschutzgesetz (Z 2 DSG)',
    'EnergieabgabenvergütungsG (Z 5b StrukturanpassungsG)',
    'EnergieabgabenvergütungsG (Z. 5a StrukturanpassungsG)',
    'EnergieabgabenvergütungsG (Nr. 5 StrukturanpassungsG)',
    'EnergieabgabenvergütungsG (Nr 5a StrukturanpassungsG)',
    'EnergieabgabenvergütungsG (Abschn. 2 StrukturanpassungsG)',
    'EnergieabgabenvergütungsG (Abschnitt III StrukturanpassungsG)',
    'EnergieabgabenvergütungsG (Buchst. a StrukturanpassungsG)',
    'EnergieabgabenvergütungsG (TP 1 StrukturanpassungsG)',
    'EnergieabgabenvergütungsG (sublit. aa StrukturanpassungsG)',
    'Datenschutzgesetz (lit. a DSG)',
  ])('excludes provision-bearing parenthetical %s (#206)', (name) => {
    expect(readLawPair(name)).toBeUndefined();
  });

  it.each([
    ['Artenschutzverordnung', 'ArtV'],
    ['Anlagenverordnung', 'AnlV'],
    ['Zivilprozessordnung', 'ZPO'],
    ['Namensrechtsgesetz', 'NrG'],
    ['Abschlussgesetz', 'AbsG'],
    ['Tarifpostgesetz', 'TPG'],
    ['Staatsgrundgesetz', 'StGG'],
    ['Gleichbehandlungsgesetz', 'GlBG'],
    ['Steiermärkisches Baugesetz', 'Stmk. BauG'],
    ['Bauordnung 2022, Tiroler', 'TBO 2022'],
    ['Bauordnung für Wien', 'BO'],
    [
      'Art. 15a B-VG zwischen dem Bund, den Ländern und den Gemeinden über einen Österreichischen Stabilitätspakt 2025',
      'ÖStP 2025',
    ],
  ])('keeps real law pair %s (%s) intact (#206)', (title, abbreviation) => {
    expect(readLawPair(`${title} (${abbreviation})`)).toEqual({ title, abbreviation });
  });

  it('matches year-bearing cited abbreviations when shortTitle carries the year and vice versa (#206)', () => {
    const fpg = { shortTitle: 'Fremdenpolizeigesetz 2005', abbreviation: 'FPG' };
    expect(
      matchesLawPair({ title: 'Fremdenpolizeigesetz 2005', abbreviation: 'FPG 2005' }, fpg),
    ).toBe(true);
    expect(matchesLawPair({ title: 'Fremdenpolizeigesetz', abbreviation: 'FPG 2005' }, fpg)).toBe(
      true,
    );
    expect(
      matchesLawPair({ title: 'Fremdenpolizeigesetz 2005', abbreviation: 'FPG 2000' }, fpg),
    ).toBe(false);
    expect(
      matchesLawPair({ title: 'Fremdenpolizeigesetz 2000', abbreviation: 'FPG 2005' }, fpg),
    ).toBe(false);

    const stgb = { shortTitle: 'Strafgesetzbuch', abbreviation: 'StGB' };
    expect(matchesLawPair({ title: 'Strafgesetzbuch', abbreviation: 'StGB 2005' }, stgb)).toBe(
      false,
    );
    expect(matchesLawPair({ title: 'Strafgesetzbuch 2005', abbreviation: 'StGB' }, stgb)).toBe(
      false,
    );

    const stjg = { shortTitle: 'Steiermärkisches Jugendgesetz', abbreviation: 'StJG 2013' };
    expect(
      matchesLawPair(
        { title: 'Steiermärkisches Jugendgesetz 2013', abbreviation: 'StJG 2013' },
        stjg,
        'steiermark',
      ),
    ).toBe(true);
    expect(
      matchesLawPair(
        { title: 'Steiermärkisches Jugendgesetz 2015', abbreviation: 'StJG 2013' },
        stjg,
        'steiermark',
      ),
    ).toBe(false);
  });

  it.each<[RisStateCode, string, string, string, string]>([
    [
      'burgenland',
      'Burgenländisches Feuerwehrgesetz 2019',
      'FwG 2019',
      'Bgld. Feuerwehrgesetz 2019',
      'Bgld. FwG 2019',
    ],
    [
      'kaernten',
      'Kärntner Bauordnung 1996',
      'BO 1996',
      'Kärntner Bauordnung 1996 - K-BO 1996',
      'K-BO 1996',
    ],
    [
      'kaernten',
      'Kärntner Jagdgesetz 2000',
      'K-JG 2000',
      'Kärntner Jagdgesetz 2000 - K-JG',
      'K-JG',
    ],
    [
      'niederoesterreich',
      'Niederösterreichische Bauordnung 2014',
      'BO 2014',
      'NÖ Bauordnung 2014',
      'NÖ BO 2014',
    ],
    [
      'niederoesterreich',
      'Niederösterreichisches Jagdgesetz 1974',
      'NÖ JG 1974',
      'NÖ Jagdgesetz 1974',
      'NÖ JG',
    ],
    [
      'oberoesterreich',
      'Oberösterreichische Bauordnung 1994',
      'BauO 1994',
      'Oö. Bauordnung 1994',
      'Oö. BauO 1994',
    ],
    [
      'oberoesterreich',
      'Oberösterreichisches Landesbeamtengesetz 1993',
      'Oö. LBG 1993',
      'Oö. Landesbeamtengesetz 1993',
      'Oö. LBG',
    ],
    [
      'salzburg',
      'Salzburger Landessicherheitsgesetz',
      'LSG',
      'Salzburger Landessicherheitsgesetz',
      'S.LSG',
    ],
    [
      'salzburg',
      'Salzburger Baupolizeigesetz 1997',
      'BauPolG 1997',
      'Baupolizeigesetz 1997',
      'BauPolG',
    ],
    [
      'steiermark',
      'Steiermärkisches Baugesetz',
      'BauG',
      'Steiermärkisches Baugesetz',
      'Stmk. BauG',
    ],
    ['steiermark', 'Stmk. Baugesetz', 'Stmk. BauG', 'Steiermärkisches Baugesetz', 'Stmk. BauG'],
    ['tirol', 'Tiroler Bauordnung 2022', 'TBO 2022', 'Bauordnung 2022, Tiroler', 'TBO 2022'],
    ['tirol', 'Tiroler Gemeindeordnung 2001', 'TGO 2001', 'Gemeindeordnung 2001, Tiroler', 'TGO'],
    ['vorarlberg', 'Vorarlberger Baugesetz', 'BauG', 'Baugesetz', 'BauG.'],
    ['vorarlberg', 'Vorarlberger Baugesetz', 'Vlbg. BauG', 'Baugesetz', 'BauG.'],
    ['wien', 'Bauordnung für Wien', 'BO', 'Bauordnung für Wien', 'BO für Wien'],
    ['wien', 'Wiener Bauordnung', 'BO', 'Bauordnung für Wien', 'BO für Wien'],
    ['wien', 'Wiener Gleichbehandlungsgesetz', 'GBG', 'Wiener Gleichbehandlungsgesetz', 'W-GBG'],
    ['wien', 'Wiener Reinhaltegesetz', 'ReiG', 'Wiener Reinhaltegesetz', 'Wr. ReiG'],
    ['wien', 'Wiener Gebrauchsabgabegesetz 1966', 'GAG 1966', 'Gebrauchsabgabegesetz 1966', 'GAG'],
  ])(
    'matches state-normalized pair in %s: %s (%s) ↔ %s (%s) (#206)',
    (state, citedTitle, citedAbbr, shortTitle, abbreviation) => {
      expect(
        matchesLawPair(
          { title: citedTitle, abbreviation: citedAbbr },
          { shortTitle, abbreviation },
          state,
        ),
      ).toBe(true);
    },
  );

  it('rejects state-normalized mismatches and omits state normalization on federal lookups (#206)', () => {
    const boWien = { shortTitle: 'Bauordnung für Wien', abbreviation: 'BO für Wien' };
    const besoldung = { shortTitle: 'Besoldungsordnung 1994', abbreviation: 'BO 1994' };
    expect(matchesLawPair({ title: 'Bauordnung für Wien', abbreviation: 'BO' }, boWien)).toBe(
      false,
    );
    expect(
      matchesLawPair({ title: 'Bauordnung für Wien', abbreviation: 'BO' }, besoldung, 'wien'),
    ).toBe(false);
    expect(
      matchesLawPair({ title: 'Bauordnung für Wien', abbreviation: 'BO 1994' }, boWien, 'wien'),
    ).toBe(false);
    const tbo = { shortTitle: 'Bauordnung 2022, Tiroler', abbreviation: 'TBO 2022' };
    expect(
      matchesLawPair({ title: 'Tiroler Bauordnung 2022', abbreviation: 'TBO 2022' }, tbo),
    ).toBe(false);
    expect(
      matchesLawPair({ title: 'Tiroler Bauordnung 2022', abbreviation: 'TBO 2022' }, tbo, 'wien'),
    ).toBe(false);
  });

  it('guards pairCompatible and pairAbbreviationCompatible against other-act suffixes, protocols, and conflicts (#206)', () => {
    expect(
      pairCompatible(
        { title: 'Staatsgrundgesetz', abbreviation: 'StGG' },
        {
          shortTitle: 'Staatsgrundgesetz über die allgemeinen Rechte der Staatsbürger',
          abbreviation: 'StGG',
        },
      ),
    ).toBe(true);
    expect(
      pairCompatible(
        { title: 'Grundversorgungsgesetz', abbreviation: 'GVG' },
        { shortTitle: 'Grundversorgungsgesetz – Bund 2005', abbreviation: 'GVG-B 2005' },
      ),
    ).toBe(true);
    expect(
      pairCompatible(
        { title: 'Passgesetz', abbreviation: 'PassG' },
        { shortTitle: 'Passgesetz-Durchführungsverordnung', abbreviation: 'PassG-DV' },
      ),
    ).toBe(false);
    expect(
      pairCompatible(
        { title: 'Gleichbehandlungsgesetz', abbreviation: 'GlBG' },
        { shortTitle: 'Bundes-Gleichbehandlungsgesetz', abbreviation: 'B-GlBG' },
      ),
    ).toBe(false);
    expect(
      pairCompatible(
        { title: 'Europäische Menschenrechtskonvention', abbreviation: 'EMRK' },
        {
          shortTitle: 'Europäische Menschenrechtskonvention (Protokoll Nr. 4)',
          abbreviation: 'EMRK',
        },
      ),
    ).toBe(false);
    expect(
      pairAbbreviationCompatible(
        { title: 'Wiener Mindestsicherungsgesetz', abbreviation: 'WMG' },
        {
          shortTitle: 'Bedarfsorientierte Mindestsicherung in Wien (WMG-VO 2017)',
          abbreviation: 'WMG-VO 2017',
        },
        'wien',
      ),
    ).toBe(false);
    expect(
      pairAbbreviationCompatible(
        {
          title: 'Steiermärkisches Landeslehrer-Dienstrechts-Ausführungsgesetz',
          abbreviation: 'StLLDAG',
        },
        { shortTitle: 'Verordnung zum StLLDAG', abbreviation: 'StLLDAG-V 2013' },
        'steiermark',
      ),
    ).toBe(false);
    expect(
      pairCompatible(
        { title: 'Strafgesetzbuch 2005', abbreviation: 'StGB' },
        { shortTitle: 'Strafgesetzbuch', abbreviation: 'StGB' },
      ),
    ).toBe(false);
    expect(
      matchesLawPair(
        { title: 'Bauordnung für Wien', abbreviation: 'BO' },
        { shortTitle: 'Bauordnung für Wien - BO für Wien', abbreviation: 'BO für Wien' },
        'wien',
      ),
    ).toBe(true);
  });

  it.each<[string, (n: number) => string]>([
    ['repeated parentheses', (n) => `Datenschutzgesetz ${'()'.repeat(Math.floor(n / 2))}(DSG)`],
    [
      'repeated Art keyword inside parens',
      (n) => `Datenschutzgesetz (${'Art '.repeat(Math.floor(n / 4))}DSG)`,
    ],
    [
      'repeated Art. keyword inside parens',
      (n) => `Datenschutzgesetz (${'Art. '.repeat(Math.floor(n / 5))}DSG)`,
    ],
    [
      'repeated Paragraph keyword inside parens',
      (n) => `Datenschutzgesetz (${'Paragraph '.repeat(Math.floor(n / 10))}DSG)`,
    ],
    [
      'repeated Anlage keyword inside parens',
      (n) => `Datenschutzgesetz (${'Anlage '.repeat(Math.floor(n / 7))}DSG)`,
    ],
    [
      'repeated sub-provision markers inside parens',
      (n) =>
        `Datenschutzgesetz (${'Abschn. Nr. Buchst. sublit. TP Z '.repeat(Math.floor(n / 33))}DSG)`,
    ],
    ['long line ending in newline break', (n) => `${'§1 x'.repeat(Math.floor(n / 4))}\ny`],
    [
      'CRLF breaks throughout',
      (n) => `Datenschutzgesetz${'  \r\n'.repeat(Math.floor(n / 4))}(DSG)`,
    ],
  ])(
    'readLawPair stays linear on %s (#206)',
    (_shape, make) => {
      const cpuMs = (text: string) => {
        const start = process.threadCpuUsage();
        let runs = 0;
        let ms = 0;
        do {
          readLawPair(text);
          runs++;
          const { user, system } = process.threadCpuUsage(start);
          ms = (user + system) / 1_000;
        } while (ms < 10);
        return ms / runs;
      };
      for (let size = 5_000; size <= 320_000; size *= 2) {
        expect(cpuMs(make(size)), `${size} characters`).toBeLessThan(150);
      }
      const [small, large] = [make(5_000), make(320_000)];
      expect(Math.min(...[0, 1, 2, 3, 4].map(() => cpuMs(large) / cpuMs(small)))).toBeLessThan(256);
    },
    0,
  );
});

/**
 * One law per line: jurisdiction | short title | abbreviation | original gazette number | the
 * names that cite it ("-": none). A law no name cites is one a title search returned for a name
 * that cites another law. The twelve names that resolve without the spelled-out search carry a "*".
 */
const LAWS = `
federal | 1. Waffengesetz-Durchführungsverordnung | 1. WaffV | 164/1997 | -
federal | 2. Waffengesetz-Durchführungsverordnung | 2. WaffV | 313/1998 | 2. Waffengesetz-DurchführungsV
federal | Adelsaufhebungsgesetz | - | 211/1919 | AdelsaufhebungsG
federal | Aktiengesetz | AktG | 98/1965 | AktienG
federal | Allgemeines Pensionsgesetz | APG | 142/2004 | -
federal | Altlastensanierungsgesetz | ALSAG | 299/1989 | AltlastensanierungsG
federal | Angestelltengesetz | AngG | 292/1921 | -
federal | Apothekengesetz | ApoG | 5/1907 | ApothekenG
federal | ArbeitnehmerInnenschutzgesetz | ASchG | 450/1994 | -
federal | Arbeitsinspektionsgesetz 1993 | ArbIG | 27/1993 | ArbeitsinspektionsG
federal | Arbeitsmarktpolitik-Finanzierungsgesetz | AMPFG | 315/1994 | Arbeitsmarktpolitik-FinanzierungsG
federal | Arbeitsmarktservicegesetz | AMSG | 313/1994 | ArbeitsmarktserviceG
federal | Arbeitsruhegesetz | ARG | 144/1983 | ArbeitsruheG
federal | Arbeitsstättenverordnung | AStV | 368/1998 | -
federal | Arbeitszeitgesetz | AZG | 461/1969 | ArbeitszeitG
federal | Arzneiwareneinfuhrgesetz 2002 | - | 28/2002 | ArzneiwareneinfuhrG 2002
federal | Ärztegesetz 1998 | ÄrzteG 1998 | 169/1998 | *ÄrzteG · *ÄrzteG 1998
federal | Asylgesetz 2005 | AsylG 2005 | 100/2005 | *AsylG 2005 · *AsylG
federal | Asylgesetz-Durchführungsverordnung 2005 | AsylG-DV 2005 | 448/2005 | -
federal | AUA-Betriebspensions-Änderungsgesetz | - | 155/2023 | AUA-Betriebspensions-ÄnderungsG
federal | Außerstreitgesetz | AußStrG | 111/2003 | -
federal | Bauarbeiter-Urlaubs- und Abfertigungsgesetz | BUAG | 414/1972 | Bauarbeiter-Urlaubs- und AbfertigungsG
federal | Baurechtsgesetz | BauRG | 86/1912 | BaurechtsG
federal | Behinderteneinstellungsgesetz | BEinstG | 22/1970 | -
federal | Berufsausbildungsgesetz | BAG | 142/1969 | BerufsausbildungsG
federal | Berufsreifeprüfungsgesetz | BRPG | 68/1997 | BerufsreifeprüfungsG
federal | Betriebliches Mitarbeiter- und Selbständigenvorsorgegesetz | BMSVG | 100/2002 | Betriebliches Mitarbeiter- und SelbständigenvorsorgeG
federal | Betriebsrats-Geschäftsordnung 1974 | BRGO 1974 | 355/1974 | Betriebsrats-GeschäftsO 1974
federal | Bewertungsgesetz 1955 | BewG 1955 | 148/1955 | -
federal | Bildungsdokumentationsgesetz 2020 | BilDokG 2020 | 20/2021 | -
federal | Bodenschätzungsgesetz 1970 | BoSchätzG 1970 | 233/1970 | BodenschätzungsG 1970
federal | Bodenwertabgabegesetz | BWAG | 285/1960 | BodenwertabgabeG
federal | Börsegesetz 2018 | BörseG 2018 | 107/2017 | *BörseG
federal | Bundes-Gleichbehandlungsgesetz | B-GlBG | 100/1993 | Bundes-GleichbehandlungsG
federal | Bundesgesetzblattgesetz | BGBlG | 100/2003 | -
federal | Bundeshaushaltsgesetz 2013 | BHG 2013 | 139/2009 | BundeshaushaltsG 2013
federal | Bundesministeriengesetz 1986 | BMG | 76/1986 | -
federal | Bundespräsidentenwahlgesetz 1971 | BPräsWG | 57/1971 | BundespräsidentenwahlG 1971
federal | Bundesstraßengesetz 1971 | BStG 1971 | 286/1971 | -
federal | Bundesvergabegesetz 2018 | BVergG 2018 | 65/2018 | -
federal | Bundesvergabegesetz Konzessionen 2018 | BVergGKonz 2018 | 65/2018 | -
federal | Bundesvergabegesetz Verteidigung und Sicherheit 2012 | BVergGVS 2012 | 10/2012 | -
federal | Chemikaliengesetz 1996 | ChemG 1996 | 53/1997 | ChemikalienG 1996
federal | COFAG-Neuordnungs- und Abwicklungsgesetz | COFAG-NoAG | 86/2024 | COFAG-Neuordnungs- und AbwicklungsG
federal | E-Government-Gesetz | E-GovG | 10/2004 | -
federal | eHealth-Verordnung 2025 | eHealthV 2025 | 11/2025 | -
federal | Ehegesetz | EheG | 807/1938 | *EheG
federal | Einkommensteuergesetz 1988 | EStG 1988 | 400/1988 | -
federal | Eisenbahnbuchgesetz | EisBG | 70/1874 | -
federal | Eisenbahngesetz 1957 | EisbG | 60/1957 | EisenbahnG 1957
federal | Eisenbahnkreuzungsverordnung 2012 | EisbKrV | 216/2012 | -
federal | Endbesteuerungsgesetz | - | 11/1993 | EndbesteuerungsG
federal | Entgeltfortzahlungsgesetz | EFZG | 399/1974 | EntgeltfortzahlungsG
federal | Epidemiegesetz 1950 | EpiG | 186/1950 | EpidemieG 1950
federal | Familienlastenausgleichsgesetz 1967 | FLAG | 376/1967 | FamilienlastenausgleichsG 1967
federal | Finanzmarkt-Geldwäschegesetz | FM-GwG | 118/2016 | -
federal | Finanzstrafgesetz | FinStrG | 129/1958 | -
federal | Forstgesetz 1975 | ForstG | 440/1975 | *ForstG 1975 · *ForstG
federal | Fremdenpolizeigesetz 2005 | FPG | 100/2005 | FremdenpolizeiG 2005 · FremdenpolizeiG
federal | Führerscheingesetz-Durchführungsverordnung | FSG-DV | 320/1997 | FührerscheinG-DurchführungsV
federal | Gebührengesetz 1957 | GebG | 267/1957 | GebührenG 1957
federal | Gehaltsgesetz 1956 | GehG | 54/1956 | -
federal | Gelegenheitsverkehrs-Gesetz 1996 | GelverkG | 112/1996 | -
federal | Genossenschaftsgesetz | GenG | 70/1873 | -
federal | Gesellschafter-Ausschlussgesetz | GesAusG | 75/2006 | Gesellschafter-AusschlussG
federal | Gesundheitstelematikgesetz 2012 | GTelG 2012 | 111/2012 | GesundheitstelematikG 2012
federal | Gewerbeordnung 1994 | GewO 1994 | 194/1994 | -
federal | Glücksspielgesetz | GSpG | 620/1989 | GlücksspielG
federal | Grenzkontrollgesetz | GrekoG | 435/1996 | GrenzkontrollG
federal | Grundsteuergesetz 1955 | GrStG 1955 | 149/1955 | GrundsteuerG 1955
federal | Güterbeförderungsgesetz 1995 | GütbefG | 593/1995 | -
federal | Impfschadengesetz | - | 371/1973 | ImpfschadenG
federal | Informationsordnungsgesetz | InfOG | 102/2014 | -
federal | Informationsverordnung – InfoV | InfoV | 58/2015 | -
federal | Integrationsgesetz | IntG | 68/2017 | IntegrationsG
federal | Kinderbetreuungsgeldgesetz | KBGG | 103/2001 | KinderbetreuungsgeldG
federal | Kommunalsteuergesetz 1993 | KommStG 1993 | 819/1993 | -
federal | Konsumentenschutzgesetz | KSchG | 140/1979 | -
federal | Körperschaftsteuergesetz 1988 | KStG 1988 | 401/1988 | -
federal | Krankenanstalten- und Kuranstaltengesetz | KAKuG | 1/1957 | -
federal | Krankenanstalten-Arbeitszeitgesetz | KA-AZG | 8/1997 | Krankenanstalten-ArbeitszeitG
federal | Luftfahrtgesetz | LFG | 253/1957 | LuftfahrtG 1958
federal | Mediengesetz | MedienG | 314/1981 | *MedienG
federal | Meldegesetz 1991 | MeldeG | 9/1992 | *MeldeG
federal | Mietrechtsgesetz | MRG | 520/1981 | MietrechtsG
federal | Mineralrohstoffgesetz | MinroG | 38/1999 | -
federal | Mutterschutzgesetz 1979 | MSchG | 221/1979 | -
federal | Niederlassungs- und Aufenthaltsgesetz | NAG | 100/2005 | -
federal | Niederlassungs- und Aufenthaltsgesetz-Durchführungsverordnung | NAG-DV | 451/2005 | -
federal | Notariatsordnung | NO | 75/1871 | NotariatsO
federal | Notifikationsgesetz 1999 | NotifG 1999 | 183/1999 | NotifikationsG 1999
federal | Notwegegesetz | - | 140/1896 | NotwegeG
federal | Öffnungszeitengesetz 2003 | - | 48/2003 | ÖffnungszeitenG 2003
federal | Parteiengesetz 2012 | PartG | 56/2012 | ParteienG 2012
federal | Passgesetz 1992 | - | 839/1992 | *PassG
federal | Patentgesetz 1970 | - | 259/1970 | PatentG 1970
federal | Pensionskassen-Rechnungsparameterverordnung | PK-RPV | 15/2016 | Pensionskassen-RechnungsparameterV
federal | Personenstandsgesetz 2013 | PStG 2013 | 16/2013 | PersonenstandsG · PersonenstandsG 2013
federal | Preisgesetz 1992 | - | 145/1992 | -
federal | Privatradiogesetz | PrR-G | 20/2001 | PrivatradioG 2001
federal | Prüf- und Begutachtungsstellenverordnung | PBStV | 78/1998 | -
federal | Punzierungsgesetz 2000 | - | 24/2001 | PunzierungsG
federal | Rechtsanwaltstarifgesetz | RATG | 189/1969 | RechtsanwaltstarifG
federal | Sanitätergesetz | SanG | 30/2002 | SanitäterG
federal | Schwerarbeitsverordnung | - | 104/2006 | SchwerarbeitsV
federal | Sicherheitspolizeigesetz | SPG | 566/1991 | SicherheitspolizeiG
federal | Sonn- und Feiertags-Betriebszeitengesetz | BZG | 129/1984 | Sonn- und Feiertags-BetriebszeitenG
federal | Sozialhilfe-Grundsatzgesetz | SH-GG | 41/2019 | Sozialhilfe-GrundsatzG 2019
federal | Spaltungsgesetz | SpaltG | 304/1996 | -
federal | Staatsbürgerschafts-Übergangsrecht 1985 | StbG | 311/1985 | -
federal | Staatsbürgerschaftsgesetz 1985 | StbG | 311/1985 | -
federal | Straßenverkehrsordnung 1960 | StVO 1960 | 159/1960 | -
federal | Suchtmittelgesetz | SMG | 112/1997 | SuchtmittelG
federal | Telekommunikationsgesetz 2021 | TKG 2021 | 190/2021 | -
federal | Tierärztegesetz | TÄG | 171/2021 | TierärzteG
federal | Tierschutzgesetz | TSchG | 118/2004 | TierschutzG 2005 · TierschutzG
federal | Übergangsbestimmungen für das COVID-19-Maßnahmengesetz | - | 69/2023 | -
federal | Universitätsgesetz 2002 | UG | 120/2002 | UniversitätsG 2002
federal | Unterbringungsgesetz | UbG | 155/1990 | -
federal | Verbotsgesetz 1947 | VerbotsG | 13/1945 | *VerbotsG
federal | Verbrechensopfergesetz | VOG | 288/1972 | VerbrechensopferG
federal | Vereinsgesetz 2002 | VerG | 66/2002 | VereinsG 2002
federal | Vereinsgesetz-Durchführungsverordnung | VerGV | 60/2005 | -
federal | Versammlungsgesetz 1953 | - | 98/1953 | VersammlungsG · VersammlungsG 1953
federal | Versicherungsvertragsgesetz | VersVG | 2/1959 | VersicherungsvertragsG
federal | Verwaltungsstrafgesetz 1991 | VStG | 52/1991 | -
federal | Volksbefragungsgesetz 1989 | VBefrG | 356/1989 | VolksbefragungsG 1989
federal | Volksbegehrengesetz 2018 | VoBeG | 106/2016 | -
federal | VwG-Aufwandersatzverordnung | VwG-AufwErsV | 517/2013 | -
federal | Waffengesetz 1996 | WaffG | 12/1997 | WaffenG 1996
federal | Wählerevidenzgesetz 2018 | WEviG | 106/2016 | WählerevidenzG
federal | Wehrgesetz 2001 | WG 2001 | 146/2001 | WehrG 2001
federal | Weingesetz 2009 | - | 111/2009 | WeinG 2009
federal | Wirtschaftliche Eigentümer Registergesetz | WiEReG | 136/2017 | -
federal | Wirtschaftskammergesetz 1998 | WKG | 103/1998 | WirtschaftskammerG 1998
federal | Wirtschaftstreuhandberufsgesetz 2017 | WTBG 2017 | 137/2017 | WirtschaftstreuhandberufsG 2017
federal | Zivildienstgesetz 1986 | ZDG | 679/1986 | ZivildienstG
federal | Ziviltechnikerkammer-Wahlordnung 2022 | ZT-WO 2022 | 290/2022 | Ziviltechnikerkammer-WahlO
federal | Zollrechts-Durchführungsgesetz | ZollR-DG | 659/1994 | Zollrechts-DurchführungsG
federal | Zustellgesetz | ZustG | 200/1982 | ZustellG
burgenland | Bgld. Feuerwehrgesetz 2019 | Bgld. FwG 2019 | 100/2019 | Bgld FeuerwehrG 2019
burgenland | Bgld. Kurzparkzonengebührengesetz | - | 51/1992 | Bgld KurzparkzonengebührenG
kaernten | Kärntner Bauordnung 1996 - K-BO 1996 | K-BO 1996 | 62/1996 | BauO Krnt
kaernten | Kärntner Dienstrechtsgesetz 1994 - K-DRG 1994 | K-DRG 1994 | 71/1994 | DienstrechtsG Krnt 1994
kaernten | Kärntner Grundversorgungsgesetz - K-GrvG | K-GrvG | 43/2006 | GrundversorgungsG Krnt 2006
kaernten | Kärntner Jagdgesetz 2000 - K-JG | K-JG | 21/2000 | JagdG Krnt 2000 · Krnt JagdG 2000
kaernten | Kärntner Kundmachungsgesetz - K-KMG | K-KMG | 25/1986 | Krnt KundmachungsG
kaernten | Kärntner Landeskrankenanstalten-Betriebsgesetz - K-LKABG | K-LKABG | 44/1993 | Krnt Landeskrankenanstalten-BetriebsG
kaernten | Kärntner Landessicherheitsgesetz - K-LSiG | K-LSiG | 74/1977 | LandessicherheitsG Krnt · Krnt LandessicherheitsG
kaernten | Kärntner Naturschutzgesetz 2002 - K-NSG 2002 | K-NSG 2002 | 79/2002 | -
kaernten | Kärntner Spiel- und Glücksspielautomatengesetz | K-SGAG | 110/2012 | Spiel- und GlücksspielautomatenG Krnt
kaernten | Kärntner Straßengesetz 2017 - K-StrG 2017 | K-StrG 2017 | 8/2017 | -
kaernten | Kärntner Vergaberechtsschutzgesetz 2018 | K-VergRG 2018 | 84/2018 | Krnt VergaberechtsschutzG
kaernten | Tierartenschutzverordnung | - | 3/1989 | -
niederoesterreich | Authentische Interpretation NÖ Bauordnung 2014 und NÖ Raumordnungsgesetz 2014 | - | 13/2018 | -
niederoesterreich | Dienstausweis Dienstabzeichen Aufsichtsorgane NÖ Hundehaltegesetz | - | 4001/2-0 | -
niederoesterreich | Gesetz, mit dem das NÖ Hundehaltegesetz authentisch interpretiert wird | - | 5/2020 | -
niederoesterreich | NÖ Bauordnung 2014 | NÖ BO 2014 | 1/2015 | NÖ BauO · BauO NÖ 2014 · Nö BauO
niederoesterreich | NÖ Fischereigesetz 2001 | NÖ FischG 2001 | 6550-6 | Nö FischereiG · Nö FischereiG 2001
niederoesterreich | NÖ Gebrauchsabgabegesetz 1973 | - | 3700-8 | GebrauchsabgabeG NÖ 1973,
niederoesterreich | NÖ Grundversorgungsgesetz | - | 9240-2 | -
niederoesterreich | NÖ Hundeabgabegesetz 1979 | - | 3702-9 | Nö HundeabgabeG
niederoesterreich | NÖ Hundehaltegesetz | - | 4001-3 | Nö HundehalteG
niederoesterreich | NÖ Jagdgesetz 1974 | NÖ JG | 6500-29 | JagdG NÖ 1974 · Nö JagdG 1974
niederoesterreich | NÖ Jagdverordnung | NÖ JVO | 6500/1-57 | Nö JagdV
niederoesterreich | NÖ Kanalgesetz 1977 | - | 8230-9 | KanalG NÖ 1977
niederoesterreich | NÖ Landesbürgerevidenzengesetz 2019 | - | 27/2019 | Nö LandesbürgerevidenzenG
niederoesterreich | NÖ Landtagswahlordnung 1992 | LWO | 0300-10 | Nö LandtagswahlO 1992
niederoesterreich | NÖ Naturschutzgesetz 2000 | NÖ NSchG 2000 | 5500-11 | NÖ NschG · NÖ NSchG 2000 · NÖ NschG 2000
niederoesterreich | NÖ Pflichtschulgesetz 2018 | - | 47/2018 | Nö PflichtschulG
niederoesterreich | NÖ Prostitutionsgesetz | - | 4005-3 | Nö ProstitutionsG
niederoesterreich | NÖ Rettungsdienstgesetz 2017 | NÖ RDG | 101/2016 | RettungsdienstG NÖ 2017
niederoesterreich | NÖ Straßengesetz 1999 | - | 8500-3 | NÖ StraßenG 1999 · StraßenG Nö 1999
niederoesterreich | NÖ Veranstaltungsgesetz | - | 7070-2 | Nö VeranstaltungsG
oberoesterreich | Oö. Bauordnung 1994 | Oö. BauO 1994 | 66/1994 | Oö BauO · Oö BauO 1994 · BauO OÖ 1994
oberoesterreich | Oö. Chancengleichheitsgesetz | Oö. ChG | 41/2008 | Oö ChancengleichheitsG
oberoesterreich | Oö. Fischereigesetz 2020 | - | 41/2020 | -
oberoesterreich | Oö. Glücksspielautomatengesetz | - | 35/2011 | Oö GlücksspielautomatenG
oberoesterreich | Oö. Landesbeamtengesetz 1993 | Oö. LBG | 11/1994 | Oö LandesbeamtenG
oberoesterreich | Oö. Natur- und Landschaftsschutzgesetz 2001 | Oö. NSchG 2001 | 129/2001 | Oö NSchG
oberoesterreich | Oö. Polizeistrafgesetz | Oö. PolStG | 36/1979 | Oö PolStG
oberoesterreich | Oö. Raumordnungsgesetz 1994 | Oö. ROG 1994 | 114/1993 | Oö RaumOG · Oö RaumOG 1994
oberoesterreich | Oö. Sozialhilfegesetz 1998 | Oö. SHG 1998 | 82/1998 | Oö SozialhilfeG 1998
oberoesterreich | Oö. Straßengesetz 1991 | - | 84/1991 | Oö StraßenG 1991
oberoesterreich | Oö. Tourismusgesetz 2018 | Oö. TG 2018 | 3/2018 | Oö TourismusG 2018
oberoesterreich | Oö. Wasserversorgungsgesetz 2015 | Oö. WVG 2015 | 35/2015 | -
salzburg | Baupolizeigesetz 1997 | BauPolG | 40/1997 | BauPolG Slbg 1997 · Sbg BaupolizeiG · Sbg BaupolizeiG 1997
salzburg | Bebauungsgrundlagengesetz | BGG | 69/1968 | Sbg BebauungsgrundlagenG · BebauungsgrundlagenG Slbg 1968
salzburg | Bioabfallverordnung 2010 | - | 40/2010 | Sbg BioabfallV 2010
salzburg | Jagdgesetz 1993 | JG | 100/1993 | JagdG Slbg 1993
salzburg | Salzburger Bautechnikgesetz 2015 | BauTG 2015 | 1/2016 | Sbg BautechnikG
salzburg | Salzburger Landessicherheitsgesetz | S.LSG | 57/2009 | Sbg LandessicherheitsG
salzburg | Salzburger Nationalparkgesetz 2014 | S.NPG | 3/2015 | Sbg NationalparkG
salzburg | Salzburger Raumordnungsgesetz 2009 | ROG 2009 | 30/2009 | Sbg RaumOG 2009
steiermark | Artenschutzverordnung (Schutz von wild wachsenden Pflanzen, von Natur aus wild lebenden Tieren einschließlich Vögel) | - | 40/2007 | -
steiermark | Land- und forstwirtschaftliches Landeslehrer-Dienstrechts-Ausführungsgesetz 2013 | StLLDAG | 75/2013 | -
steiermark | Steiermärkisches Baugesetz | Stmk. BauG | 59/1995 | BauG Stmk 1995 · Stmk BauG
steiermark | Steiermärkisches Jagdgesetz 1986 | - | 23/1986 | Stmk JagdG · JagdG Stmk · JagdG Stmk 1986
steiermark | Steiermärkisches Landeslehrer-Dienstrechts-Ausführungsgesetz 2018 – StLDAG 2018 | StLDAG 2018 | 72/2018 | -
steiermark | Steiermärkisches Pflichtschulerhaltungsgesetz 2004 | StPEG 2004 | 71/2004 | -
steiermark | Steiermärkisches Raumordnungsgesetz 2010 | StROG | 49/2010 | -
steiermark | Stmk. Luftreinhalteverordnung 2011 | - | 2/2012 | Stmk LuftreinhalteV
steiermark | Verordnung zum Steiermärkischen land- und forstwirtschaftlichen Landeslehrer-Dienstrechts-Ausführungsgesetz 2013 | StLLDAG-V 2013 | 77/2013 | -
tirol | Abfallwirtschaftsgesetz, Tiroler | - | 3/2008 | Tir AbfallwirtschaftsG
tirol | Bauordnung 2022, Tiroler | TBO 2022 | 44/2022 | BauO Tir 2022 · Tir BauO
tirol | Gemeinde-Vertragsbedienstetengesetz 2012 | G-VBG 2012 | 119/2011 | Tir Gemeinde-VertragsbedienstetenG 2012
tirol | Gemeindeordnung 2001, Tiroler | TGO | 36/2001 | Tir GemeindeO 2001
tirol | Höfegesetz, Tiroler | THG | 47/1900 | Tir HöfeG
tirol | Jagdgesetz 2004 - TJG 2004, Tiroler, Achte Durchführungsverordnung | - | 29/2023 | -
tirol | Jagdgesetz 2004 - TJG 2004, Tiroler, Dritte Durchführungsverordnung | - | 44/2004 | -
tirol | Jagdgesetz 2004 - TJG 2004, Tiroler, Erste Durchführungsverordnung | - | 118/2015 | -
tirol | Jagdgesetz 2004, Tiroler | TJG 2004 | 41/2004 | JagdG Tir 2004 · Tir JagdG 2004
tirol | Kundmachung gemäß § 14 Abs. 2 Tiroler Naturschutzgesetz 2005 | - | 75/2018 | -
tirol | Naturschutzgesetz 2005, Tiroler | TNSchG 2005 | 26/2005 | -
tirol | Parkabgabegesetz 2006, Tiroler | - | 9/2006 | ParkabgabeG Tir · Tir ParkabgabeG 2006
tirol | Privatzimmervermietungsgesetz | - | 29/1959 | PrivatzimmervermietungsG Tir 1959
tirol | Raumordnungsgesetz 2022, Tiroler | TROG 2022 | 43/2022 | Tir RaumOG
tirol | Rettungsdienstgesetz 2009, Tiroler | - | 69/2009 | Tir RettungsdienstG 2009
tirol | Schischulgesetz 1995, Tiroler | - | 15/1995 | Tir SchischulG
tirol | Straßengesetz, Tiroler | - | 13/1989 | Tir StraßenG
tirol | Tourismusgesetz 2006, Tiroler | TTG 2006 | 19/2006 | Tir TourismusG 2006
tirol | Vergabenachprüfungsgesetz 2018, Tiroler | TVNG 2018 | 94/2018 | -
vorarlberg | Baugesetz | BauG. | 52/2001 | BauG Vlbg 2001 · Vlbg BauG 2001
vorarlberg | Jagdgesetz | JG. | 32/1988 | JagdG Vlbg
vorarlberg | Planzeichenverordnung | PZV | 24/2023 | Vlbg PlanzeichenV
vorarlberg | Raumplanungsgesetz | RPG | 39/1996 | Vlbg RaumplanungsG 1996
vorarlberg | Tierzuchtgesetz | - | 63/2019 | Vlbg TierzuchtG
wien | Bauordnung für Wien | BO für Wien | 11/1930 | Wr BauO 1930 · BauO Wr
wien | Besoldungsordnung 1994 | BO 1994 | 55/1994 | Wr BesoldungsO 1994
wien | Dienstordnung 1994 | DO 1994 | 56/1994 | Wr DienstO 1994
wien | Gebrauchsabgabegesetz 1966 | GAG | 20/1966 | Wr GebrauchsabgabeG 1966
wien | Parkometergesetz 2006 | - | 9/2006 | Wr ParkometerG
wien | Pensionsordnung 1995 | PO 1995 | 67/1995 | Wr PensionsO 1995
wien | Verwaltungsgericht-Dienstrechtsgesetz | VGW-DRG | 84/2012 | Wr Verwaltungsgericht-DienstrechtsG
wien | Wiener Ausländergrunderwerbsgesetz | - | 11/1998 | AusländergrunderwerbsG Wr 1998
wien | Wiener Baumschutzgesetz | - | 27/1974 | BaumschutzG Wr. 1974
wien | Wiener Gleichbehandlungsgesetz | W-GBG | 18/1996 | Wr GleichbehandlungsG
wien | Wiener Kleingartengesetz 1996 | WKlG 1996 | 57/1996 | Wr KleingartenG
wien | Wiener Mindestsicherungsgesetz (WMG) | WMG | 38/2010 | Wr MindestsicherungsG
wien | Wiener Reinhaltegesetz | Wr. ReiG | 47/2007 | ReinhalteG Wr
wien | Wiener Tierhaltegesetz | Wiener Tierhaltegesetz | 39/1987 | TierhalteG Wr
wien | Wiener Weinbaugesetz | - | 55/2020 | Wr WeinbauG
wien | Wiener Wettengesetz | - | 26/2016 | WettenG Wr 2016
`;

/** Names whose title search returns only laws the name does not cite, all of them in LAWS. */
const ONLY_ANOTHER_LAW = `
AsylG 1997 · AsylG 1991 · COVID-19-MaßnahmenG 2020 · PreisG 1976 · BundesministerienG 1973
WaffenG 1967 · ÄrzteG 1949 · AufenthaltsG · BundesvergabeG 2002 · BundesvergabeG 1997
TelekommunikationsG 2003 · VolksbegehrenG 1973 · BundesvergabeG 2006 · COVID-19-MaßnahmenG
VereinsG 1951 · BauO Tir 2011 · NÖ HundehalteG 2002, · Stmk ArtenschutzV · JagdG Stmk 1954
GrundversorgungsG NÖ 2007 · TierartenschutzV Krnt 1988 · Krnt NaturschutzG 1953
Sbg RaumOG 1977 · Stmk RaumOG 1974 · Krnt StraßenG 1978 · Tir RaumOG 1972 · Tir RaumOG 1994
Stmk PflichtschulerhaltungsG 1970 · Oö Natur- und LandschaftsschutzG 1982
Tir VergabenachprüfungsG 2002 · Tir RaumOG 2001
Stmk Landeslehrer-Dienstrechts-AusführungsG 1998 · Tir NaturschutzG 1997 · Tir BauO 2001
Tir BauO 2011 · Tir RaumOG 2011 · Tir RaumOG 2016 · JagdG Tir 1983 · BauO Tir 1989
BauO Tir 1998 · FischereiG OÖ 1983 · WasserversorgungsG OÖ 1997 · BauO NÖ 1996
`;

/** Names RIS resolves as cited: abbreviations the spelling-out makes no law's title of. */
const RESOLVE_AS_CITED = `
BEinstG · EStG 1988 · FM-GwG · VStG 1950 · GehG · ZustG · StVO 1960 · WiEReG · VwG-AufwErsV
UbG · WaffG · GebG · VStG · InfOG · InfoV · GewO 1994 · BilDokG 2020 · AngG · GenG · AußStrG
AußStrG 2005 · ApG 1907 · GSpG · GSpG 1989, · VStG 1991, · GütbefG 1995, · StVO 1960,
KommStG 1993 · ApG · BVergG 2018 · WaffG 1996 · ASchG 1994 · VStG 1991 · KAKuG 2001 · StbG 1985
EisbG · AStV · MinroG · PartG · StVO · ASchG · GewO · GSpG 1989 · TSchG · GütbefG 1995
eHealthV · eHealthV 2025 · FinStrG · GehG 1956 · E-GovG 2004 · MSchG · SpaltG · VerG 2002
EisbKrV 2012 · EStG · BStG 1971 · BewG 1955 · BGBlG 1985 · KSchG · KStG 1988 · KAKuG · GelVerkG
ASchG 1972 · PBStV 1998
`;

interface Law {
  readonly abbreviation?: string;
  readonly cites: readonly string[];
  readonly originalGazetteNumber: string;
  readonly shortTitle: string;
  readonly state?: RisStateCode;
}

const lines = (table: string) => table.trim().split('\n');
const names = (list: string) => list.split(/ · |\n/).filter((name) => name !== '');

const laws: readonly Law[] = lines(LAWS).map((line) => {
  const [state = '', shortTitle = '', abbreviation, gazette = '', cites = ''] = line.split(' | ');
  return {
    cites: cites === '-' ? [] : names(cites),
    originalGazetteNumber: gazette,
    shortTitle,
    ...(abbreviation !== '-' && { abbreviation }),
    ...(state !== 'federal' && { state: state as RisStateCode }),
  };
});

/** The titles of every tabled law of the name's jurisdiction that passes as the one it cites. */
function lawsNamedBy(cite: string): string[] {
  const name = readShortLawName(cite);
  if (name === undefined) return [];
  return laws
    .filter((law) => law.state === name.state)
    .filter((law) => matchShortLawName(name, law, AS_OF, name.state) !== undefined)
    .map((law) => law.shortTitle);
}

describe('a shortened name reaches the law it cites and no other (#141)', () => {
  const cited = laws.flatMap((law) => law.cites.map((cite) => [cite, law.shortTitle] as const));

  it('tables the whole sample', () => {
    expect(cited.filter(([cite]) => !cite.startsWith('*'))).toHaveLength(188);
    expect(cited.filter(([cite]) => cite.startsWith('*'))).toHaveLength(12);
    expect(names(ONLY_ANOTHER_LAW)).toHaveLength(43);
    expect(names(RESOLVE_AS_CITED)).toHaveLength(64);
  });

  it.each(cited)('"%s" → %s', (cite, title) => {
    expect(lawsNamedBy(cite.replaceAll('*', ''))).toEqual([title]);
  });

  it.each([...names(ONLY_ANOTHER_LAW), ...names(RESOLVE_AS_CITED)])('"%s" → none', (cite) => {
    expect(readShortLawName(cite)).toBeDefined();
    expect(lawsNamedBy(cite)).toEqual([]);
  });
});

describe('readShortLawName', () => {
  it.each([
    ['PrivatstiftungsG', { full: 'Privatstiftungsgesetz', short: 'PrivatstiftungsG' }],
    ['NotariatsO', { full: 'Notariatsordnung', short: 'NotariatsO' }],
    ['SchwerarbeitsV', { full: 'Schwerarbeitsverordnung', short: 'SchwerarbeitsV' }],
    ['KosmetikVO', { full: 'Kosmetikverordnung', short: 'KosmetikVO' }],
    ['RaumOG', { full: 'Raumordnungsgesetz', short: 'RaumOG' }],
    // Every shortened word and hyphen part, and only those.
    [
      'FührerscheinG-DurchführungsV',
      {
        full: 'Führerscheingesetz-Durchführungsverordnung',
        short: 'FührerscheinG-DurchführungsV',
      },
    ],
    [
      'ImmissionsschutzG-Luft',
      { full: 'Immissionsschutzgesetz-Luft', short: 'ImmissionsschutzG-Luft' },
    ],
    [
      'Natur- und LandschaftsschutzG',
      { full: 'Natur- und Landschaftsschutzgesetz', short: 'Natur- und LandschaftsschutzG' },
    ],
    // The year, wherever it stands beside a marker.
    ['TierschutzG 2005', { full: 'Tierschutzgesetz', short: 'TierschutzG', year: '2005' }],
    ['TierschutzG 2005', { full: 'Tierschutzgesetz', short: 'TierschutzG', year: '2005' }],
    ['JagdG Tir 2004', { full: 'Jagdgesetz', short: 'JagdG', state: 'tirol', year: '2004' }],
    ['JagdG 2004 Tir', { full: 'Jagdgesetz', short: 'JagdG', state: 'tirol', year: '2004' }],
    // What a cite writes after the name.
    ['AufenthaltsG (NAG)', { full: 'Aufenthaltsgesetz', short: 'AufenthaltsG' }],
    ['EpidemieG 1950 (EpiG)', { full: 'Epidemiegesetz', short: 'EpidemieG', year: '1950' }],
    ['GSpG 1989,', { full: 'GSpgesetz', short: 'GSpG', year: '1989' }],
    ['BauG.', { full: 'Baugesetz', short: 'BauG' }],
  ])('reads %s', (name, expected) => {
    expect(readShortLawName(name)).toEqual(expected);
  });

  it.each([
    ['Krnt', 'kaernten'],
    ['Ktn', 'kaernten'],
    ['Slbg', 'salzburg'],
    ['Sbg', 'salzburg'],
    ['Tir', 'tirol'],
    ['Vlbg', 'vorarlberg'],
    ['Vbg', 'vorarlberg'],
    ['Stmk', 'steiermark'],
    ['NÖ', 'niederoesterreich'],
    ['OÖ', 'oberoesterreich'],
    ['Wr', 'wien'],
    ['Bgld', 'burgenland'],
  ])(
    'takes the marker %s off either end, in any case, with or without its period',
    (marker, state) => {
      const expected = { full: 'Bauordnung', short: 'BauO', state };
      for (const written of [marker, `${marker}.`, marker.toLowerCase(), marker.toUpperCase()]) {
        expect(readShortLawName(`${written} BauO`)).toEqual(expected);
        expect(readShortLawName(`BauO ${written}`)).toEqual(expected);
      }
    },
  );

  // Letters of a marker inside a word, a state written out, and a marker inside a longer name.
  it.each([
    'WrG',
    'TirG',
    'StmkV',
    'NÖBauO',
    'TirNSchG 2005',
    'Tiroler JagdG 2004',
    'JagdG Tirol',
    'Wiener BauO',
    'Salzburger FestspielfondsG',
    'GeschäftsO der Nö Landesregierung',
    '2. DurchführungsV zum Tir JagdG 2004',
  ])('reads no state from %s', (name) => {
    expect(readShortLawName(name)).toBeDefined();
    expect(readShortLawName(name)).not.toHaveProperty('state');
  });

  it.each([
    // No lowercase letter before the ending, or no ending at all.
    'MRG',
    'StVG',
    'B-VG',
    'VwGVG 2014',
    'ABGB',
    'Privatstiftungsgesetz',
    'Krnt Landesverfassung',
    'NÖ ROG 2014',
    'AutobahnVignette',
    // A marker or a year and nothing else.
    'Tir',
    '2004',
    '',
    // A gazette or EU act number follows the name.
    '6. COVID-19-SchutzmaßnahmenV BGBl II 537/2021',
    'AbsonderungsV RGBl Nr. 39/1915',
    'LebensmittelVO (EU) 1169/2011',
    'StatusVO 2024/1347',
  ])('spells out nothing in "%s"', (name) => {
    expect(readShortLawName(name)).toBeUndefined();
  });

  it('reads a name of 200 characters and none longer', () => {
    expect(readShortLawName(`${'a'.repeat(199)}G`)).toBeDefined();
    expect(readShortLawName(`${'a'.repeat(200)}G`)).toBeUndefined();
  });
});

describe('comparableLawName — one law name in the forms RIS and citers write it (#147)', () => {
  it.each([
    ['EStG 1988', 'estg 1988'],
    ['Geo.', 'GEO'],
    ['AVG 1991,', 'AVG 1991'],
    ['BauG.', 'BauG'],
    ['Stmk.  BauG', 'stmk. baug'],
    ['Bundesstraßen-Mautgesetz', 'Bundesstrassen- Mautgesetz'],
    ['BFA-VG – DV', 'BFA-VG-DV'],
    ['B -GlBG', 'B-GlBG'],
  ])('%j is %j', (one, other) => {
    expect(comparableLawName(one)).toBe(comparableLawName(other));
  });

  it.each([
    ['EStG', 'EStG 1988'],
    ['BauG', 'Stmk. BauG'],
    ['PassG', 'PassG-DV'],
    ['ApoG', 'Apo G'],
    ['1. WaffV', '1 WaffV'],
  ])('%j is not %j', (one, other) => {
    expect(comparableLawName(one)).not.toBe(comparableLawName(other));
  });
});

/*
 * What a record says about the name a title search was sent: `Titel` matches anywhere, so "PassG"
 * also returns the regulation implementing it (#144). Every record is RIS's own as in force on
 * 2026-12-15, abbreviation and short title as filed ("-" none).
 */
describe('lawNameStanding — whether a record is another law than the one cited (#144)', () => {
  const standing = (cited: string, abbreviation: string, shortTitle: string) =>
    lawNameStanding(cited, {
      shortTitle,
      ...(abbreviation !== '-' && { abbreviation }),
    });

  it.each([
    ['IG L', 'IG-L', '-', 'whole'],
    ['UVP G', 'UVP-G 2000', '-', 'whole'],
    ['PB ZV 2018', 'PB-ZV\u00a02018', '-', 'whole'],
    ['PB ZV', 'PB-ZV\u202f2018', '-', 'whole'],
    ['BFA VG', 'BFA-VG – DV', '-', 'other-act'],
    ['IG L', 'AbgKlassV', 'IG-L – Abgasklassen-Kennzeichnungsverordnung', 'other-act'],
    ['IG-L', 'IG L', '-', 'open'],
    ['IG L', '-', 'IG-L', 'open'],
    ['B VG', 'B-VG-B', '-', 'open'],
    ['AB CD-EF', 'AB-CD EF', '-', 'open'],
  ])('#151 reads %s against %s and %s', (cite, abbreviation, title, expected) => {
    expect(standing(cite, abbreviation, title)).toBe(expected);
  });

  it.each([
    ['PassG', 'PassG-DV', 'Passgesetz-Durchführungsverordnung'],
    ['PassG 1992', 'PassG-DV', 'Passgesetz-Durchführungsverordnung'],
    ['passg.', 'PassG-DV', 'Passgesetz-Durchführungsverordnung'],
    ['Passgesetz', 'PassG-DV', 'Passgesetz-Durchführungsverordnung'],
    ['FSG', 'FSG-GV', 'Führerscheingesetz-Gesundheitsverordnung'],
    ['FSG', 'FSG-FRV', 'Feuerwehr- und Rettungsverordnung'],
    ['AsylG 2005', 'AsylG-DV 2005', 'Asylgesetz-Durchführungsverordnung 2005'],
    ['StO', 'StO-KVO 2026', 'Steueroasen-Kundmachungs-Verordnung 2026'],
    ['UGB', 'UGB-SchweVO', 'UGB-Schwellenwerte-Verordnung'],
    ['BVwG', 'BVwG-EVV', 'BVwG-elektronischer-Verkehr-Verordnung'],
    ['Krypto-MPfG', '-', 'Krypto-MPfG-Durchführungsverordnung'],
    // An abbreviation that is no act's, beside a title that names one.
    [
      'NEHG',
      'NEHG-EMV-LuF',
      'NEHG-Entlastungsmaßnahmenverordnung für die Land- und Forstwirtschaft',
    ],
    ['DLT-Verordnung', 'DLT-VVG', 'DLT-Verordnung-Vollzugsgesetz'],
    // The further act abbreviated in the title, whole or in its last part.
    ['TSG', '-', 'TSG-Werttarif-VO'],
    ['VuV', '-', 'VuV-Plausibilisierungs-VO'],
    ['UGB', '-', 'UGB-Formblatt-V'],
    // An act of procedure, and one that amends.
    ['AusG', 'AusG-GO', 'Geschäftsordnung zum Ausschreibungsgesetz 1989'],
    ['B-VG', '-', 'B-VG-Novelle betreffend Volksanwaltschaft'],
    ['UrhG', 'UrhG-Nov. 1996', 'Urheberrechtsgesetz-Novelle 1996'],
    ['Urheberrechtsgesetz', 'UrhG-Nov. 1996', 'Urheberrechtsgesetz-Novelle 1996'],
    // A spaced dash before an act written out.
    ['BFA-VG', 'BFA-VG – DV', 'BFA-VG – Durchführungsverordnung'],
    ['Weingesetz', '-', 'Weingesetz – Kontrollverordnung'],
    ['Weingesetz 2009', '-', 'Weingesetz – Kontrollverordnung'],
    ['Zivilprozessordnung', 'EGZPO', 'Zivilprozessordnung - Einführungsgesetz'],
    ['IG-L', 'AbgKlassV', 'IG-L – Abgasklassen-Kennzeichnungsverordnung'],
    // The bare kind of act, after one written out.
    ['Arbeitsruhegesetz', 'ARG-VO', 'Arbeitsruhegesetz-Verordnung'],
  ])('"%s" names another act than %s, %s', (cited, abbreviation, title) => {
    expect(standing(cited, abbreviation, title)).toBe('other-act');
  });

  it.each([
    ['FSG', 'FSG', 'Führerscheingesetz'],
    ['EStG', 'EStG 1988', 'Einkommensteuergesetz 1988'],
    ['HOG 2017', 'HOG', 'Heimopferrentengesetz'],
    ['Geo', 'Geo.', 'Geschäftsordnung für die Gerichte I. und II. Instanz'],
    ['BFA-VG', 'BFA-VG', 'BFA-Verfahrensgesetz'],
    ['Passgesetz', '-', 'Passgesetz 1992'],
    ['Aufenthaltsgesetz', 'NAG', 'Niederlassungs- und Aufenthaltsgesetz'],
    [
      'CMR',
      '-',
      'Übereinkommen über den Beförderungsvertrag im internationalen Straßengüterverkehr (CMR)',
    ],
    // However either side spaces its dash.
    ['Immissionsschutzgesetz-Luft', 'IG-L', 'Immissionsschutzgesetz – Luft'],
    ['Immissionsschutzgesetz – Luft', 'IG-L', 'Immissionsschutzgesetz – Luft'],
    ['Immissionsschutzgesetz', 'IG-L', 'Immissionsschutzgesetz – Luft'],
    // A spaced dash before the title's own abbreviation.
    ['Informationsverordnung', 'InfoV', 'Informationsverordnung – InfoV'],
    ['Schienenfahrzeuglärmverordnung', '-', 'Schienenfahrzeuglärmverordnung – SchLV 2021'],
    ['Ausschreibungsgesetz', 'AusG-GO', 'Geschäftsordnung zum Ausschreibungsgesetz 1989'],
  ])('"%s" stands whole in %s, %s', (cited, abbreviation, title) => {
    expect(standing(cited, abbreviation, title)).toBe('whole');
  });

  it.each([
    // A qualifier behind the act: a subject, a region, a ministry.
    ['EmRegV', 'EmRegV-OW 2017', 'Emissionsregisterverordnung 2017'],
    ['PVO', 'PVO-EU', 'Parameterverordnung'],
    ['GVG', 'GVG-B 2005', 'Grundversorgungsgesetz – Bund 2005'],
    ['EPVO', 'EPVO-BSG', 'Eignungsprüfungsverordnung-Binnenschifffahrtsgewerbe'],
    ['Entsorgungsverordnung', 'EntsorgungsV-See 2022', 'Entsorgungsverordnung-See 2022'],
    ['MeldeVO', '-', 'MeldeVO-Eisb 2006'],
    // The kind of act behind a name that is none.
    ['UVP', 'UVP-G 2000', 'Umweltverträglichkeitsprüfungsgesetz 2000'],
    ['ORF', 'ORF-G', 'ORF-Gesetz'],
    // One whose abbreviation ends like an act's: the record does not say which it is.
    ['LTG', 'LTG-VO 2015', 'Lenkertaggeld-Verordnung 2015'],
    ['BHAG', 'BHAG-G', 'Buchhaltungsagenturgesetz'],
    // The last part of a compound, or one in the middle.
    ['UHG', 'B-UHG', 'Bundes-Umwelthaftungsgesetz'],
    ['LärmG', 'Bundes-LärmG', 'Bundes-Umgebungslärmschutzgesetz'],
    ['VVG', 'DLT-VVG', 'DLT-Verordnung-Vollzugsgesetz'],
    ['MPfG', '-', 'Krypto-MPfG-Durchführungsverordnung'],
    // A longer word that starts or ends with the name, and a record that never carries it.
    ['Pass', 'PassG-DV', 'Passgesetz-Durchführungsverordnung'],
    ['Gesetz', 'PassG-DV', 'Passgesetz-Durchführungsverordnung'],
    ['EStG', '-', 'Bausparen'],
  ])('"%s" leaves it open for %s, %s', (cited, abbreviation, title) => {
    expect(standing(cited, abbreviation, title)).toBe('open');
  });

  it('leaves it open for a record that names its law nowhere', () => {
    expect(lawNameStanding('PassG', {})).toBe('open');
  });
});

describe('matchShortLawName', () => {
  const match = (
    cite: string,
    law: Parameters<typeof matchShortLawName>[1],
    { asOf = AS_OF, state }: { asOf?: string; state?: RisStateCode } = {},
  ) => {
    const name = readShortLawName(cite);
    if (name === undefined) throw new Error(`unreachable — ${cite} is a shortened name`);
    return matchShortLawName(name, law, asOf, state ?? name.state);
  };

  it.each([
    // The law carries the cited year, or neither has one.
    ['WaffenG 1996', 'Waffengesetz 1996', 'WaffG', '12/1997', 0],
    ['WaffenG 1996', 'Waffengesetz 1996', 'WaffG', '12/1997', 0],
    ['PrivatstiftungsG', 'Privatstiftungsgesetz', 'PSG', '694/1993', 0],
    // Only its abbreviation carries the year, though its gazette is a later one.
    [
      'Stmk Güter- und Seilwege-LandesG 1969',
      'Steiermärkisches Güter- und Seilwege-Landesgesetz',
      'GSLG 1969',
      '21/1970',
      0,
    ],
    // The cite omits the year the law carries.
    ['WaffenG', 'Waffengesetz 1996', 'WaffG', '12/1997', 1],
    ['Stmk JugendG', 'Steiermärkisches Jugendgesetz', 'StJG 2013', '81/2013', 1],
    // The law carries no year: its original gazette is no later than the cited one.
    ['LuftfahrtG 1958', 'Luftfahrtgesetz', 'LFG', '253/1957', 2],
    ['Sbg LandessicherheitsG 2009', 'Salzburger Landessicherheitsgesetz', 'S.LSG', '57/2009 ', 2],
  ])('%s is %s (%s, %s), year rank %i', (cite, shortTitle, abbreviation, gazette, yearRank) => {
    const law = { abbreviation, originalGazetteNumber: gazette, shortTitle };
    expect(match(cite, law)).toMatchObject({ yearRank });
  });

  it.each([
    ['another year in the title', 'WaffenG 1967', 'Waffengesetz 1996', 'WaffG', '12/1997'],
    [
      'another year in the title, the gazette earlier',
      'WaffenG 2005',
      'Waffengesetz 1996',
      'WaffG',
      '12/1997',
    ],
    [
      'another year in the abbreviation alone',
      'Stmk JugendG 2015',
      'Steiermärkisches Jugendgesetz',
      'StJG 2013',
      '81/2013',
    ],
    ['a gazette after the cited year', 'LuftfahrtG 1936', 'Luftfahrtgesetz', 'LFG', '253/1957'],
    [
      'a gazette number without a year',
      'GrundversorgungsG NÖ 2007',
      'NÖ Grundversorgungsgesetz',
      undefined,
      '9240-2',
    ],
    ['no gazette number', 'LuftfahrtG 1958', 'Luftfahrtgesetz', 'LFG', undefined],
    ['no short title', 'LuftfahrtG', undefined, 'LFG', '253/1957'],
  ])('is not the law with %s', (_why, cite, shortTitle, abbreviation, originalGazetteNumber) => {
    expect(match(cite, { abbreviation, originalGazetteNumber, shortTitle })).toBeUndefined();
  });

  it('takes no yearless law for a cited year after the in-force date', () => {
    // The Datenschutzgesetz in force in 1995 is the one of 1978; its gazette precedes 2000 too.
    const dsg1978 = {
      abbreviation: 'DSG',
      originalGazetteNumber: '565/1978',
      shortTitle: 'Datenschutzgesetz',
    };
    expect(match('DatenschutzG 2000', dsg1978, { asOf: '1995-01-01' })).toBeUndefined();
    expect(match('DatenschutzG 1990', dsg1978, { asOf: '1995-01-01' })).toMatchObject({
      yearRank: 2,
    });
  });

  /** [cite, title, the abbreviation RIS files]: one way RIS writes a title per row. */
  it.each([
    ['JagdG Krnt 2000', 'Kärntner Jagdgesetz 2000 - K-JG', 'K-JG'],
    ['Krnt AgrarbehördeG', 'Kärntner Agrarbehördegesetz – K-ABG', 'K-ABG'],
    ['Krnt AbgabenorganisationsG', 'Kärntner Abgabenorganisationsgesetz, K-AOG', 'K-AOG'],
    ['Wr MindestsicherungsG', 'Wiener Mindestsicherungsgesetz (WMG)', 'WMG'],
    [
      'Stmk Gemeinde-KommissionsgebührenV 2017',
      'Gemeinde-Kommissionsgebührenverordnung 2017 – Stmk. GKGebV',
      'Stmk. GKGebV',
    ],
    // The appended abbreviation is not the one filed, or none is.
    ['Krnt SportG 1997', 'Kärntner Sportgesetz 1997 - K-SpG', 'K-SpG 1997'],
    ['Krnt OrtsbildpflegeG 1990', 'Kärntner Ortsbildpflegegesetz 1990 - K-OBG', undefined],
    [
      'Krnt Berufsqualifikationen-AnerkennungsG',
      'Kärntner Berufsqualifikationen-Anerkennungsgesetz (K-BQAG)',
      undefined,
    ],
    ['Krnt HeimV', 'Kärntner Heimverordnung - K-HeimVO', undefined],
    ['Stmk ObjektivierungsG', 'Steiermärkisches Objektivierungsgesetz – StObjG', undefined],
    // Where the state's name stands.
    ['Tir JagdG 2004', 'Jagdgesetz 2004, Tiroler', 'TJG 2004'],
    ['Wr BauO', 'Bauordnung für Wien', 'BO für Wien'],
    ['Wr ChancengleichheitsG', 'Chancengleichheitsgesetz Wien', 'CGW'],
    ['Bgld FeuerwehrG', 'Bgld. Feuerwehrgesetz 2019', 'Bgld. FwG 2019'],
    ['Bgld AbfallwirtschaftsV', 'Burgenländische Abfallwirtschaftsverordnung', undefined],
    ['2. RechtsbereinigungsG Slbg', '2. Salzburger Rechtsbereinigungsgesetz', undefined],
    [
      'Stmk Kinderbildungs- und –betreuungsG 2019',
      'Steiermärkisches Kinderbildungs- und –betreuungsgesetz 2019 – StKBBG 2019',
      'StKBBG 2019',
    ],
    ['ImmissionsschutzG-Luft', 'Immissionsschutzgesetz – Luft', 'IG-L'],
    // The cite appends the abbreviation itself.
    ['StaatsanwaltschaftsG - StAG', 'Staatsanwaltschaftsgesetz', 'StAG'],
    // The state files the law under the short form.
    ['Oö PolStG', 'Oö. Polizeistrafgesetz', 'Oö. PolStG'],
    ['NÖ NschG', 'NÖ Naturschutzgesetz 2000', 'NÖ NSchG 2000'],
    ['Vlbg KanalG', 'Kanalisationsgesetz', 'KanalG.'],
    ['Sbg HSchG', 'Salzburger Hinweisgeberschutzgesetz', 'S.HSchG'],
    ['Krnt GAbgG', 'Kärntner Gebrauchsabgabengesetz - K-GAbgG', 'K-GAbgG'],
  ])('%s is "%s" (%s)', (cite, shortTitle, abbreviation) => {
    const law = { abbreviation, originalGazetteNumber: '1/1900', shortTitle };
    expect(match(cite, law)).toBeDefined();
  });

  /** Titles that hold the spelled-out name and are another document. */
  it.each([
    ['AufenthaltsG', 'Niederlassungs- und Aufenthaltsgesetz', 'NAG'],
    ['ImmissionsschutzG', 'Immissionsschutzgesetz – Luft', 'IG-L'],
    ['GrundversorgungsG', 'Grundversorgungsgesetz – Bund 2005', 'GVG-B 2005'],
    ['GebührenanspruchsG', 'Gebührenanspruchsgesetz - Zuschlag zu den festen Beträgen', undefined],
    ['Krnt JagdG 2000', 'Kärntner Jagdgesetz 2000 - Durchführungsverordnung', undefined],
    [
      'Tir JagdG 2004',
      'Jagdgesetz 2004 - TJG 2004, Tiroler, Erste Durchführungsverordnung',
      undefined,
    ],
    [
      'Krnt WeinbauG 2005',
      'Kärntner Weinbaugesetz 2005 – Durchführungsverordnung – K-WGDV',
      'K-WGDV',
    ],
    ['Bgld BH-ÜbertragungsV', 'Bgld. BH-Übertragungsverordnung - Kraftfahrdelikte', undefined],
    ['Bgld BH-ÜbertragungsV', 'Bgld. BH-Übertragungsverordnung - WRG', undefined],
    ['Sbg UmweltfondsG', 'Salzburger Umweltfondsgesetz - Aufhebung', undefined],
    [
      'Sbg MindestsicherungsG',
      'Salzburger Mindestsicherungsgesetz; Teilaufhebung des § 13 durch den VfGH',
      undefined,
    ],
    // RIS compares letters whatever their case, and a federal law never goes by the short form
    // here: the search for it as cited found nothing.
    ['ApG', 'Allgemeines Pensionsgesetz', 'APG'],
  ])('%s is not "%s" (%s)', (cite, shortTitle, abbreviation) => {
    const law = { abbreviation, originalGazetteNumber: '1/1900', shortTitle };
    expect(match(cite, law)).toBeUndefined();
  });

  it('reads a state written out alike on both sides, given the state', () => {
    const law = {
      abbreviation: 'TJG 2004',
      originalGazetteNumber: '41/2004',
      shortTitle: 'Jagdgesetz 2004, Tiroler',
    };
    expect(match('Tiroler JagdG 2004', law, { state: 'tirol' })).toBeDefined();
    expect(match('Tiroler JagdG 2004', law)).toBeUndefined();
  });

  it('names the form it matched, with the cited year', () => {
    const law = {
      abbreviation: 'NÖ NSchG 2000',
      originalGazetteNumber: '5500-11',
      shortTitle: 'NÖ Naturschutzgesetz 2000',
    };
    expect(match('NÖ NaturschutzG 2000', law)?.readAs).toBe('Naturschutzgesetz 2000');
    expect(match('NÖ NSchG 2000', law)?.readAs).toBe('NSchG 2000');
    expect(match('NÖ NSchG', law)?.readAs).toBe('NSchG');
  });

  // In force beside the Notariatsordnung 1945, which the cite names and § 100 is no part of.
  it('names a law that carries no year without the cited one', () => {
    const law = {
      abbreviation: 'NO',
      originalGazetteNumber: '75/1871',
      shortTitle: 'Notariatsordnung',
    };
    expect(match('NotariatsO 1945', law)).toEqual({ readAs: 'Notariatsordnung', yearRank: 2 });
  });
});

describe('originalGazetteYear', () => {
  it.each([
    ['33/2013', 2013],
    // Some Styrian records carry a trailing space.
    ['71/2004 ', 2004],
    ['5500-11', undefined],
    ['6500/1-57', undefined],
    ['4001/2-0', undefined],
    [undefined, undefined],
  ])('%s → %s', (number, year) => {
    expect(originalGazetteYear(number)).toBe(year);
  });
});

it('withYear appends the cited year, if there is one', () => {
  expect(withYear('Jagdgesetz', { year: '2000' })).toBe('Jagdgesetz 2000');
  expect(withYear('Jagdgesetz', {})).toBe('Jagdgesetz');
});

describe('normalizeGenitiveLawTitle (#184)', () => {
  it.each([
    ['Bundes-Verfassungsgesetzes', 'Bundes-Verfassungsgesetz'],
    ['Datenschutzgesetzes', 'Datenschutzgesetz'],
    ['Strafgesetzbuches', 'Strafgesetzbuch'],
    ['Strafgesetzbuchs', 'Strafgesetzbuch'],
    ['Unternehmensgesetzbuches', 'Unternehmensgesetzbuch'],
    ['Einkommensteuergesetzes 1988', 'Einkommensteuergesetz 1988'],
    ['Staatsbürgerschafts-Übergangsrechts 1985', 'Staatsbürgerschafts-Übergangsrecht 1985'],
    ['Statuts der Landeshauptstadt Graz', 'Statut der Landeshauptstadt Graz'],
    ['Statutes der Landeshauptstadt Graz', 'Statut der Landeshauptstadt Graz'],
    ['Immissionsschutzgesetzes – Luft', 'Immissionsschutzgesetz – Luft'],
    ['Immissionsschutzgesetzes - Luft', 'Immissionsschutzgesetz - Luft'],
    ['Staatsvertrages', 'Staatsvertrag'],
    ['Staatsvertrags', 'Staatsvertrag'],
    ['EG-Vertrages', 'EG-Vertrag'],
    ['EG-Vertrags', 'EG-Vertrag'],
    ['Grenzgängerabkommens', 'Grenzgängerabkommen'],
    ['Übereinkommens über die Rechte des Kindes', 'Übereinkommen über die Rechte des Kindes'],
    ['Bundesgesetzes über die Presse', 'Bundesgesetz über die Presse'],
    ['Gesetzes zum Schutze des Hausrechtes', 'Gesetz zum Schutze des Hausrechtes'],
    ['Niederlassungs- und Aufenthaltsgesetzes', 'Niederlassungs- und Aufenthaltsgesetz'],
    ['Tiroler Jagdgesetzes 2004', 'Tiroler Jagdgesetz 2004'],
    ['1. COVID-19-Justiz-Begleitgesetzes', '1. COVID-19-Justiz-Begleitgesetz'],
    ['E-Government-Gesetzes', 'E-Government-Gesetz'],
    ['Rechts der Europäischen Union', 'Recht der Europäischen Union'],
  ])('%j → %j', (genitive, nominative) => {
    expect(normalizeGenitiveLawTitle(genitive)).toBe(nominative);
  });

  it.each([
    'Gesetz zum Schutze des Hausrechtes',
    'Änderung des Finanzausgleichsgesetzes 1985',
    'Durchführung des Grenzgängerabkommens',
    'Abänderung des Bundes-Verfassungsgesetzes in der Fassung von 1929 hinsichtlich des Schulwesens',
    'Übereinkommen über die Ausarbeitung eines europäischen Arzneibuches',
    'Abkommen über Bestimmungen auf dem Gebiet des internationalen Wechselprivatrechts',
    'Verordnung nach dem Tierschutzgesetz',
    'Dienstrechts-Novelle 2020',
    'Arbeitsrechts- und Sozialrechts-Änderungsgesetz',
    'rechts',
    'rechtes',
    'artgerechtes',
    'aufrechtes',
    'senkrechtes',
    'Datenschutzgesetz',
    'ABGB',
    '',
  ])('leaves nominative or non-genitive title %j intact', (title) => {
    expect(normalizeGenitiveLawTitle(title)).toBe(title);
  });

  it('leaves every nominative title in the sampled corpus untouched', () => {
    for (const law of laws) {
      expect(normalizeGenitiveLawTitle(law.shortTitle), law.shortTitle).toBe(law.shortTitle);
    }
  });

  it.each<[string, (size: number) => string]>([
    [
      'repeated non-genitive words before a genitive tail',
      (n) => `${'wort '.repeat(n / 5)}Datenschutzgesetzes`,
    ],
    ['repeated genitive suffix text in one token', (n) => `${'gesetzes'.repeat(n / 8)}x`],
    [
      'clause break followed by long genitive tail',
      (n) => `Änderung des ${'Bundes-'.repeat(n / 7)}gesetzes`,
    ],
    ['one long line ending in a break', (n) => `${'wort '.repeat(n / 5)}\nDatenschutzgesetzes`],
    ['breaks throughout', (n) => `Änderung${'  \r\n'.repeat(n / 4)}des Datenschutzgesetzes`],
  ])(
    'stays linear on %s',
    (_shape, make) => {
      const cpuMs = (text: string) => {
        const start = process.threadCpuUsage();
        let runs = 0;
        let ms = 0;
        do {
          normalizeGenitiveLawTitle(text);
          runs++;
          const { user, system } = process.threadCpuUsage(start);
          ms = (user + system) / 1_000;
        } while (ms < 10);
        return ms / runs;
      };
      for (let size = 5_000; size <= 320_000; size *= 2) {
        const text = make(size);
        expect(cpuMs(text), `${size} characters`).toBeLessThan(150);
      }
      const [small, large] = [make(5_000), make(320_000)];
      expect(Math.min(...[0, 1, 2, 3, 4].map(() => cpuMs(large) / cpuMs(small)))).toBeLessThan(256);
    },
    0,
  );
});
