/**
 * @fileoverview Source notes and parliamentary references from RIS JSON to both MCP surfaces.
 * @module tests/tools/ris-record-metadata.test
 */
import { readFileSync } from 'node:fs';
import { config } from '@cyanheads/mcp-ts-core/config';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { risLookupCitation } from '@/mcp-server/tools/definitions/ris-lookup-citation.tool.js';
import { risSearchCaseLaw } from '@/mcp-server/tools/definitions/ris-search-case-law.tool.js';
import { risSearchGazette } from '@/mcp-server/tools/definitions/ris-search-gazette.tool.js';
import { risSearchLegislation } from '@/mcp-server/tools/definitions/ris-search-legislation.tool.js';
import { risTrackChanges } from '@/mcp-server/tools/definitions/ris-track-changes.tool.js';
import { initRisService } from '@/services/ris/ris-service.js';
import { contentText, linkDestinations, readCommonMark } from './_wire.js';

beforeAll(() => initRisService(config));
afterEach(() => vi.unstubAllGlobals());

function serve(metadata: object, id: string) {
  const data = { Metadaten: { Technisch: { ID: id }, ...metadata } };
  vi.stubGlobal('fetch', async () =>
    Response.json({
      OgdSearchResult: {
        OgdDocumentResults: {
          Hits: { '#text': '1' },
          OgdDocumentReference: { Data: data },
        },
      },
    }),
  );
}

describe('Beachte', () => {
  it('preserves the note across a provision search, lookup and change feed', async () => {
    const note = 'Nur für *2023*\n1. [A] und B';
    serve(
      {
        Bundesrecht: {
          Kurztitel: 'Allgemeines bürgerliches Gesetzbuch',
          BrKons: {
            Abkuerzung: 'ABGB',
            ArtikelParagraphAnlage: '§ 11',
            Beachte: '<br/>Nur für *2023*<br/>1. [A] und B<br/>',
          },
        },
      },
      'NOR12017701',
    );
    const search = await runToolContract(risSearchLegislation, { title: 'ABGB' });
    const lookup = await runToolContract(risLookupCitation, { citation: '§ 11 ABGB' });
    const changes = await runToolContract(risTrackChanges, { application: 'BrKons' });
    expect(search.structuredContent).toMatchObject({ results: [{ beachte: note }] });
    expect(lookup.structuredContent).toMatchObject({ record: { beachte: note } });
    expect(changes.structuredContent).toMatchObject({ results: [{ beachte: note }] });
    for (const result of [search, lookup, changes]) {
      expect(readCommonMark(contentText(result))).toContain(note);
      expect(JSON.stringify(result)).not.toContain('<br/>');
    }
  });

  it('carries source notes on court searches and citation hits', async () => {
    const note = 'Metadatenquelle: DVD Recht compact, Verlag Österreich, Wien 2014';
    serve(
      {
        Judikatur: {
          Dokumenttyp: 'Rechtssatz',
          Entscheidungsdatum: '1921-10-19',
          Vfgh: {
            Sammlungsnummer: '60',
            Beachte: note,
          },
        },
      },
      'JFR_19211019_21B00028_01',
    );
    const search = await runToolContract(risSearchCaseLaw, {
      court: 'vfgh',
      collection_number: '60',
    });
    const lookup = await runToolContract(risLookupCitation, { citation: 'VfSlg 60' });
    expect(search.structuredContent).toMatchObject({ results: [{ beachte: note }] });
    expect(lookup.structuredContent).toMatchObject({ record: { beachte: note } });
    for (const result of [search, lookup])
      expect(readCommonMark(contentText(result))).toContain(note);
  });

  it('keeps the lines and repetitions in VwGH History', async () => {
    const body = readFileSync(
      new URL('../fixtures/ris/history-vwgh.json', import.meta.url),
      'utf8',
    );
    vi.stubGlobal(
      'fetch',
      async () => new Response(body, { headers: { 'Content-Type': 'application/json' } }),
    );
    const result = await runToolContract(risTrackChanges, { application: 'Vwgh' });
    const note = 'Besprechung in:\nAnwBl 1985/12, S 665;\nAnwBl 1985/12, S 665;';
    expect(result.structuredContent).toMatchObject({
      results: [{ beachte: note }, { deleted: false }],
    });
    expect(readCommonMark(contentText(result))).toContain(note);
  });
});

describe('parliamentary materials', () => {
  it('preserves ordered lists and singleton lists on gazette searches and lookup', async () => {
    serve(
      {
        Bundesrecht: {
          BgblAuth: {
            Teil: 'Teil1',
            Bgblnummer: 'BGBl. I Nr. 158/2020',
            Regierungsvorlage: { item: '310' },
            AusschussberichtBundesrat: { item: ['10495', '10528'] },
            Gesetzgebungsperiode: 'XXVII',
          },
        },
      },
      'BGBLA_2020_I_158',
    );
    const materials = {
      Regierungsvorlage: ['310'],
      AusschussberichtBundesrat: ['10495', '10528'],
      Gesetzgebungsperiode: 'XXVII',
    };
    const search = await runToolContract(risSearchGazette, { number: '158/2020', part: 'part1' });
    const lookup = await runToolContract(risLookupCitation, { citation: 'BGBl. I Nr. 158/2020' });
    expect(search.structuredContent).toMatchObject({
      results: [{ parliamentary_materials: materials }],
    });
    expect(lookup.structuredContent).toMatchObject({
      record: { parliamentary_materials: materials },
    });
    for (const result of [search, lookup]) {
      const text = readCommonMark(contentText(result));
      expect(text).toContain('10495, 10528');
      expect(text).toContain('310');
      expect(text).toContain('XXVII');
    }
  });

  it('keeps the older chamber references verbatim, without parsing the prose', async () => {
    const materials = {
      ParlamentarischeMaterialienNationalrat: 'NR: GP XXII IA 252/A AB 317 S. 41.',
      ParlamentarischeMaterialienBundesrat: 'BR: AB 6958 S. 704.',
    };
    serve(
      { Bundesrecht: { BgblPdf: { ...materials, Teil: 'Teil1', Bgblnummer: '146/2003' } } },
      '2003_146_1',
    );
    const result = await runToolContract(risSearchGazette, { number: '146/2003' });
    expect(result.structuredContent).toMatchObject({
      results: [{ parliamentary_materials: materials }],
    });
    for (const line of Object.values(materials))
      expect(readCommonMark(contentText(result))).toContain(line);
  });

  it('links state references and escapes text on both routes', async () => {
    const base = 'https://www.salzburg.gv.at/00201lpi/17Gesetzgebungsperiode/5Session/';
    const materials = {
      Gesetzgebungsperiode: '17.',
      Initiativantrag: '175',
      Ausschussbericht: '213',
      AusschussberichtLink: `${base}213.pdf`,
      InitiativantragLink: `${base}175.pdf`,
      Materialien: 'Verweis *A* [B](C)',
    };
    serve(
      { Landesrecht: { LgblAuth: { ...materials, Lgblnummer: '144/2026' } } },
      'LGBLA_SA_20261222_144',
    );
    const search = await runToolContract(risSearchGazette, {
      scope: 'salzburg',
      number: '144/2026',
    });
    const lookup = await runToolContract(risLookupCitation, {
      citation: 'LGBl. Nr. 144/2026',
      state: 'salzburg',
    });
    expect(search.structuredContent).toMatchObject({
      results: [{ parliamentary_materials: materials }],
    });
    expect(lookup.structuredContent).toMatchObject({
      record: { parliamentary_materials: materials },
    });
    for (const result of [search, lookup]) {
      expect(readCommonMark(contentText(result))).toContain(materials.Materialien);
      expect(linkDestinations(contentText(result)).toSorted()).toEqual([
        materials.InitiativantragLink,
        materials.AusschussberichtLink,
      ]);
    }
  });

  it('surfaces Einspruch and AusschussberichtNachEinspruch from live BGBl. I Nr. 158/2020 on both routes (#170)', async () => {
    const body = readFileSync(
      new URL('../fixtures/ris/search-bgblauth-158-2020-einspruch.json', import.meta.url),
      'utf8',
    );
    vi.stubGlobal(
      'fetch',
      async () => new Response(body, { headers: { 'Content-Type': 'application/json' } }),
    );
    const expected = {
      Gesetzgebungsperiode: 'XXVII',
      Initiativantrag: ['1105/A'],
      AusschussberichtNationalrat: ['519'],
      DatumNationalrat: '2020-12-21',
      NummerNationalrat: '75',
      Aenderung: ['10476'],
      AusschussberichtBundesrat: ['10495', '10528'],
      DatumBundesrat: '2020-12-22',
      NummerBundesrat: '918',
      Einspruch: ['616'],
      AusschussberichtNachEinspruch: ['617'],
    };
    const search = await runToolContract(risSearchGazette, { number: '158/2020', part: 'part1' });
    const lookup = await runToolContract(risLookupCitation, { citation: 'BGBl. I Nr. 158/2020' });
    expect(search.structuredContent).toMatchObject({
      results: [{ parliamentary_materials: expected }],
    });
    expect(lookup.structuredContent).toMatchObject({
      record: { parliamentary_materials: expected },
    });
    for (const result of [search, lookup]) {
      const text = readCommonMark(contentText(result));
      expect(text).toContain('Einspruch 616');
      expect(text).toContain('AusschussberichtNachEinspruch 617');
    }
  });

  it('surfaces multi-item, Einspruch-only, and whitespace-trimmed objection fields on both routes (#170)', async () => {
    serve(
      {
        Bundesrecht: {
          BgblAuth: {
            Teil: 'Teil1',
            Bgblnummer: 'BGBl. I Nr. 37/2006',
            Gesetzgebungsperiode: 'XXII',
            Einspruch: { item: ['1286 ', ' 1287'] },
            AusschussberichtNachEinspruch: { item: ['1342', '1343 '] },
          },
        },
      },
      'BGBLA_2006_I_37',
    );
    const multiMaterials = {
      Gesetzgebungsperiode: 'XXII',
      Einspruch: ['1286', '1287'],
      AusschussberichtNachEinspruch: ['1342', '1343'],
    };
    const multiSearch = await runToolContract(risSearchGazette, {
      number: '37/2006',
      part: 'part1',
    });
    const multiLookup = await runToolContract(risLookupCitation, {
      citation: 'BGBl. I Nr. 37/2006',
    });
    expect(multiSearch.structuredContent).toMatchObject({
      results: [{ parliamentary_materials: multiMaterials }],
    });
    expect(multiLookup.structuredContent).toMatchObject({
      record: { parliamentary_materials: multiMaterials },
    });
    for (const result of [multiSearch, multiLookup]) {
      const text = readCommonMark(contentText(result));
      expect(text).toContain('Einspruch 1286, 1287');
      expect(text).toContain('AusschussberichtNachEinspruch 1342, 1343');
      expect(text).not.toContain('1286 ,');
    }

    serve(
      {
        Bundesrecht: {
          BgblAuth: {
            Teil: 'Teil1',
            Bgblnummer: 'BGBl. I Nr. 41/2020',
            Gesetzgebungsperiode: 'XXVII',
            Einspruch: { item: '150 ' },
          },
        },
      },
      'BGBLA_2020_I_41',
    );
    const onlySearch = await runToolContract(risSearchGazette, {
      number: '41/2020',
      part: 'part1',
    });
    const onlyLookup = await runToolContract(risLookupCitation, {
      citation: 'BGBl. I Nr. 41/2020',
    });
    expect(onlySearch.structuredContent).toMatchObject({
      results: [{ parliamentary_materials: { Gesetzgebungsperiode: 'XXVII', Einspruch: ['150'] } }],
    });
    expect(onlyLookup.structuredContent).toMatchObject({
      record: { parliamentary_materials: { Gesetzgebungsperiode: 'XXVII', Einspruch: ['150'] } },
    });
    for (const result of [onlySearch, onlyLookup]) {
      const pm =
        'results' in (result.structuredContent as Record<string, unknown>)
          ? ((result.structuredContent as { results: { parliamentary_materials?: object }[] })
              .results[0]?.parliamentary_materials ?? {})
          : ((result.structuredContent as { record?: { parliamentary_materials?: object } }).record
              ?.parliamentary_materials ?? {});
      expect(pm).not.toHaveProperty('AusschussberichtNachEinspruch');
      const text = readCommonMark(contentText(result));
      expect(text).toContain('Einspruch 150');
      expect(text).not.toContain('AusschussberichtNachEinspruch');
    }
  });
});
