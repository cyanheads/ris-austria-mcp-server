/**
 * @fileoverview Tests for the ris_lookup_citation tool — deterministic classification
 * across the four resolvable routes (norm, gazette, case number, collection number), the
 * `found: false` never-throw contract for unparseable or unresolved citations, the
 * `upstream_error` throw contract, the `kind`/court/state hint overrides, alternatives_count,
 * and structuredContent/format() parity. The RIS service module is mocked (all three search
 * methods this tool routes to) so the suite is fully offline; success-path records are
 * computed with the sibling search tools' own `toRecord` mappers (the same functions this
 * tool imports) so expected values are never hand-typed against the normalizer's internals.
 * @module tests/tools/ris-lookup-citation.tool.test
 */

import { readFileSync } from 'node:fs';

import {
  JsonRpcErrorCode,
  McpError,
  serviceUnavailable,
  timeout,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { risLookupCitation } from '@/mcp-server/tools/definitions/ris-lookup-citation.tool.js';
import {
  risSearchCaseLaw,
  toRecord as toCaseLawRecord,
} from '@/mcp-server/tools/definitions/ris-search-case-law.tool.js';
import {
  risSearchGazette,
  toRecord as toGazetteRecord,
} from '@/mcp-server/tools/definitions/ris-search-gazette.tool.js';
import {
  risSearchLegislation,
  toRecord as toLegislationRecord,
} from '@/mcp-server/tools/definitions/ris-search-legislation.tool.js';
import { readDocumentLink } from '@/services/ris/document-link.js';
import { parseSearchResponse } from '@/services/ris/normalizer.js';
import { RIS_CITATION_FORMATS, RIS_COURTS } from '@/services/ris/reference/index.js';
import {
  buildCaseLawRequest,
  buildGazetteRequest,
  buildLegislationRequest,
  type RisRequest,
} from '@/services/ris/request-builder.js';
import type { RisHit, RisSearchResult } from '@/services/ris/types.js';

import {
  contentText,
  contractError,
  HOSTILE_TEXT,
  hostileHit as hostileMetadata,
  linkDestinations,
  readCommonMark,
  type ToolResult,
  WEB_URL,
} from './_wire.js';

const { searchCaseLaw, searchGazette, searchLegislation } = vi.hoisted(() => ({
  searchCaseLaw: vi.fn(),
  searchGazette: vi.fn(),
  searchLegislation: vi.fn(),
}));

vi.mock('@/services/ris/ris-service.js', () => ({
  getRisService: () => ({ searchCaseLaw, searchGazette, searchLegislation }),
}));

function fixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`../fixtures/ris/${name}`, import.meta.url), 'utf8'));
}

/** A zero-hit `RisSearchResult`, reused across every route's zero-hit found:false path. */
function zeroHits() {
  return parseSearchResponse(fixture('search-zero-hits.json'));
}

/** Compute the expected default independently of the shared date helper. */
function todayInAustria(): string {
  return new Intl.DateTimeFormat('en-CA', {
    day: '2-digit',
    month: '2-digit',
    timeZone: 'Europe/Vienna',
    year: 'numeric',
  }).format(new Date());
}

/** The norm route's guidance for a citation it could not read — nothing was searched. */
const UNREADABLE_NORM = (citation: string) =>
  `Could not read a norm citation from '${citation}'. A norm citation names a law by its abbreviation, with or without a §/Artikel number: '§ 6 DSG', 'Art 10 B-VG', 'DSG §1', or 'ABGB'. Formats: ris_list_reference topic citation_formats. For keyword search use ris_search_legislation with query.`;

/** The guidance for a citation no route classifies — nothing was searched. */
const UNCLASSIFIED = (citation: string) =>
  `Could not classify '${citation}'. Expected forms — norm: '§ 6 DSG' / 'Art 10 B-VG'; gazette: 'BGBl. I Nr. 165/1999' or year-first 'BGBl I 2018/24' (also pre-2004 and RGBl/StGBl forms, and LGBl with a state hint); case number: 'Ro 2026/03/0016', court-prefixed 'VfGH G 13/2025', an ECLI 'ECLI:AT:VFGH:2026:G13.2025', or a Rechtssatz number 'RS0022961'; collection: 'VfSlg 19.632/2012'; an RIS ELI link: 'https://www.ris.bka.gv.at/eli/bgbl/1974/60/P75/NOR12029618'. Formats: ris_list_reference topic citation_formats. Or set kind explicitly; for keyword search use ris_search_legislation / ris_search_case_law.`;

/** Await a handler call expected to reject, and narrow the rejection to an McpError. */
async function captureError(result: unknown | Promise<unknown>): Promise<McpError> {
  const err = await Promise.resolve(result).catch((e: unknown) => e);
  if (!(err instanceof McpError)) throw new Error('unreachable — expected an McpError');
  return err;
}

/** Nested record fields include ordered parliamentary lists and linked references. */
function fieldsRead(value: object): string {
  return Object.entries(value)
    .flatMap(([key, item]) => {
      if (Array.isArray(item)) {
        const values = item.map((entry: string) =>
          WEB_URL.test(entry) ? `⟨a⟩${entry}⟨/a⟩` : entry,
        );
        return [`${key} ${values.join(', ')}`];
      }
      if (typeof item !== 'string') return [];
      return [WEB_URL.test(item) ? `⟨a⟩${key}⟨/a⟩` : `${key} ${item}`];
    })
    .join(' · ');
}

/**
 * The CommonMark read-back of a resolved record's block as format() lays it out, built from the
 * `structuredContent` values: one `**field**: value` line per populated field in record order —
 * array elements joined by ", ", a nested object's string fields as "key value" joined by " · "
 * (a nested URL as a link labelled by its key), a bare URL as a link whose text is the URL — so
 * every value reads back verbatim, in its own field's line, and nothing else renders live.
 */
function recordRead(record: object): string {
  return Object.entries(record)
    .flatMap(([key, value]): string[] => {
      const line = (rendered: string) => [`⟨strong⟩${key}⟨/strong⟩: ${rendered}`];
      if (value === undefined || value === null) return [];
      if (Array.isArray(value)) return value.length === 0 ? [] : line(value.map(String).join(', '));
      if (typeof value === 'object') {
        const fields = fieldsRead(value);
        return fields === '' ? [] : line(fields);
      }
      return line(
        typeof value === 'string' && WEB_URL.test(value) ? `⟨a⟩${value}⟨/a⟩` : String(value),
      );
    })
    .join('\n');
}

/** Every URL a resolved record links, in render order: a bare URL field, then nested ones. */
function recordUrls(record: object): string[] {
  return Object.values(record).flatMap((value): string[] => {
    if (typeof value === 'string') return WEB_URL.test(value) ? [value] : [];
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return [];
    return Object.values(value as Record<string, unknown>)
      .flat()
      .filter((item): item is string => typeof item === 'string' && WEB_URL.test(item));
  });
}

/** The read-back of format()'s "Resolved document" heading, as it precedes the record block. */
const RECORD_HEADING = '⟨heading_open⟩\n\nResolved document\n\n⟨heading_close⟩\n\n';

/**
 * Assert format()'s record block reads back, through a CommonMark parse, as exactly
 * {@link recordRead} of `record` — every populated field in its own line, verbatim, in record
 * order, with nothing added — and that the text links exactly the record's URLs, in order. The
 * block is what follows the "Resolved document" heading, up to an `alternatives_count` trailer.
 */
function expectRecordRendered(text: string, record: object): void {
  const read = readCommonMark(text);
  expect(read).toContain(RECORD_HEADING);
  const block = read
    .slice(read.indexOf(RECORD_HEADING) + RECORD_HEADING.length)
    .replace(/\n\n⟨strong⟩alternatives_count⟨\/strong⟩: \d+$/u, '');
  expect(block).toBe(recordRead(record));
  expect(linkDestinations(text)).toEqual(recordUrls(record));
}

beforeEach(() => {
  searchCaseLaw.mockReset();
  searchGazette.mockReset();
  searchLegislation.mockReset();
});

describe('umlaut spelling after a literal law miss (#164)', () => {
  const doctors = parseSearchResponse(fixture('search-brkons-aerztegesetz-1998-section-3.json'));
  const in_force_as_of = '2026-12-22';

  it.each(['§ 3 Aerztegesetz 1998', '§ 3 AerzteG 1998'])(
    'resolves %s once after earlier retries',
    async (citation) => {
      searchLegislation.mockImplementation(async ({ title }: { title: string }) =>
        title === 'Ärztegesetz 1998' ? doctors : zeroHits(),
      );
      const result = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect(result.structuredContent).toMatchObject({
        found: true,
        record: { document_number: 'NOR40260657' },
        resolution_note: expect.stringContaining('umlaut'),
      });
      expect(contentText(result)).toContain('Ärztegesetz 1998');
      const calls = searchLegislation.mock.calls;
      expect(calls.filter(([p]) => p.title.includes('Ä'))).toHaveLength(1);
      expect(calls.at(-1)?.[0]).toMatchObject({
        title: 'Ärztegesetz 1998',
        sectionFrom: '3',
        sectionTo: '3',
        inForceAsOf: in_force_as_of,
      });
      expect(calls.every(([, , budget]) => budget !== undefined && budget === calls[0]?.[2])).toBe(
        true,
      );
    },
  );

  it.each(['§ 3 Aerztegesetz 1997', '§ 4 Aerztegesetz 1998', '§ 3 Aerztekammergesetz 1998'])(
    'rejects a different law, year or section for %s',
    async (citation) => {
      searchLegislation.mockImplementation(async ({ title }: { title: string }) =>
        title.includes('Ä') ? doctors : zeroHits(),
      );
      const result = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect(searchLegislation.mock.calls.at(-1)?.[0].title).toContain('Ä');
      expect(result.structuredContent).toMatchObject({ found: false });
    },
  );

  it('does not try another spelling after an existing resolution', async () => {
    searchLegislation.mockResolvedValue(doctors);
    await runToolContract(risLookupCitation, { citation: '§ 3 Ärztegesetz 1998', in_force_as_of });
    expect(searchLegislation).toHaveBeenCalledTimes(1);
  });
});

describe('risLookupCitation — include_decisions on a resolved headnote (#142)', () => {
  type Decision = Readonly<Record<string, string>>;

  async function lookup(citation: string, payload: string, args: Record<string, unknown> = {}) {
    searchCaseLaw.mockResolvedValue(parseSearchResponse(fixture(payload)));
    const result = await runToolContract(risLookupCitation, { citation, ...args });
    expect(result.isError).not.toBe(true);
    const { record } = result.structuredContent as {
      record: Record<string, unknown> & { decisions?: Decision[] };
    };
    return { record, text: contentText(result) };
  }

  /** format()'s record block: the scalar fields, then one bullet per decision. */
  function expectDecisionsRendered(text: string, record: { decisions?: Decision[] }): void {
    const { decisions, ...rest } = record;
    const read = readCommonMark(text);
    const block = read
      .slice(read.indexOf(RECORD_HEADING) + RECORD_HEADING.length)
      .replace(/\n\n⟨strong⟩alternatives_count⟨\/strong⟩: \d+$/u, '');
    expect(block).toBe(
      [
        `${recordRead(rest)}\n⟨strong⟩decisions⟨/strong⟩:`,
        '⟨bullet_list_open⟩',
        ...decisions!.flatMap((d) => ['⟨list_item_open⟩', fieldsRead(d), '⟨list_item_close⟩']),
        '⟨bullet_list_close⟩',
      ].join('\n\n'),
    );
    expect(linkDestinations(text)).toEqual([
      ...recordUrls(rest),
      ...decisions!.flatMap((d) => (d.document_url === undefined ? [] : [d.document_url])),
    ]);
  }

  it('returns both decisions of RS0133704, the T1 annotation on 6 Ob 113/24x only', async () => {
    const { record, text } = await lookup('RS0133704', 'search-justiz-rs0133704.json', {
      include_decisions: true,
    });
    expect(
      record.decisions!.map((d) => [
        d.case_number,
        d.decision_date,
        d.annotation?.includes('(T1)'),
      ]),
    ).toEqual([
      ['6 Ob 56/21k', '2021-06-23', false],
      ['6 Ob 113/24x', '2025-07-03', true],
    ]);
    expectDecisionsRendered(text, record);
    expect(text).not.toContain('[object Object]');
  });

  // One citation per route to a headnote that lists decisions: Rechtssatz number, ECLI,
  // Geschäftszahl. VwGH headnotes list none, so its routes have no row.
  it.each([['RS0133704'], ['ECLI:AT:OGH0002:2021:RS0133704'], ['6Ob56/21k']])(
    'reaches the record resolved from "%s"',
    async (citation) => {
      const { record, text } = await lookup(citation, 'search-justiz-rs0133704.json', {
        include_decisions: true,
      });
      expect(record.decision_type).toBe('Rechtssatz');
      expect(record.decisions!.length).toBeGreaterThan(0);
      expectDecisionsRendered(text, record);
    },
  );

  it('reaches a VfSlg headnote RIS lists without its full text, and leaves the full text alone', async () => {
    const page = parseSearchResponse(fixture('search-vfgh-vfslg-19632-both.json'));
    const [fullText, headnote] = page.hits;
    const args = { citation: 'VfSlg 19.632/2012', include_decisions: true };

    searchCaseLaw.mockResolvedValue({ ...page, hits: [headnote!], total: 1 });
    const result = await runToolContract(risLookupCitation, args);
    const { kind, record } = result.structuredContent as {
      kind: string;
      record: Record<string, unknown> & { decisions: Decision[] };
    };
    expect(kind).toBe('collection_number');
    expect(record.document_number).toBe('JFR_09879686_11U00466_2_01');
    expect(record.decisions).toHaveLength(1);
    expectDecisionsRendered(contentText(result), record);

    searchCaseLaw.mockResolvedValue({ ...page, hits: [fullText!, headnote!] });
    const both = await runToolContract(risLookupCitation, args);
    expect(both.structuredContent).toMatchObject({
      record: { document_number: 'JFT_09879686_11U00466_2_00' },
    });
    expect((both.structuredContent as { record: object }).record).not.toHaveProperty('decisions');
  });

  it('reads back Markdown-active text in every field of a decision', async () => {
    const page = parseSearchResponse(fixture('search-justiz-rs0133704.json'));
    const [hit] = page.hits;
    const decisions = Object.values(HOSTILE_TEXT).map((text) => ({
      annotation: text,
      caseNumber: text,
      documentUrl: 'https://ogd.ris.bka.gv.at/Dokument.wxe?Abfrage=Justiz&Dokumentnummer=J_(X)_*Y*',
    }));
    searchCaseLaw.mockResolvedValue({
      ...page,
      hits: [{ ...hit!, metadata: { ...hit!.metadata, decisions } }],
    });
    const result = await runToolContract(risLookupCitation, {
      citation: 'RS0133704',
      include_decisions: true,
    });
    const { record } = result.structuredContent as { record: { decisions: Decision[] } };
    expect(record.decisions).toHaveLength(decisions.length);
    expectDecisionsRendered(contentText(result), record);
  });

  it.each([[{}], [{ include_decisions: false }]])(
    'leaves the record as it is without the flag (%j)',
    async (args) => {
      const { record, text } = await lookup('RS0133704', 'search-justiz-rs0133704.json', args);
      expect(record).not.toHaveProperty('decisions');
      expectRecordRendered(text, record);
    },
  );

  it('answers a norm citation the same with the flag as without it', async () => {
    searchLegislation.mockResolvedValue(parseSearchResponse(fixture('search-brkons-celex.json')));
    const plain = await runToolContract(risLookupCitation, { citation: '§ 6 DSG' });
    const flagged = await runToolContract(risLookupCitation, {
      citation: '§ 6 DSG',
      include_decisions: true,
    });
    expect(plain.structuredContent).toMatchObject({ found: true, kind: 'norm' });
    expect(flagged.structuredContent).toEqual(plain.structuredContent);
    expect(flagged.content).toEqual(plain.content);
  });
});

describe('risLookupCitation — unclassifiable citations', () => {
  it('returns found:false, kind:"unknown" with the verbatim guidance, and calls no service method', async () => {
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const input = risLookupCitation.input.parse({ citation: '42/2020' });
    const result = await risLookupCitation.handler(input, ctx);

    expect(result).toEqual({
      found: false,
      kind: 'unknown',
      guidance:
        "Could not classify '42/2020'. Expected forms — norm: '§ 6 DSG' / 'Art 10 B-VG'; gazette: 'BGBl. I Nr. 165/1999' or year-first 'BGBl I 2018/24' (also pre-2004 and RGBl/StGBl forms, and LGBl with a state hint); case number: 'Ro 2026/03/0016', court-prefixed 'VfGH G 13/2025', an ECLI 'ECLI:AT:VFGH:2026:G13.2025', or a Rechtssatz number 'RS0022961'; collection: 'VfSlg 19.632/2012'; an RIS ELI link: 'https://www.ris.bka.gv.at/eli/bgbl/1974/60/P75/NOR12029618'. Formats: ris_list_reference topic citation_formats. Or set kind explicitly; for keyword search use ris_search_legislation / ris_search_case_law. For a case number, pass court explicitly. See ris_list_reference topic courts.",
    });
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(searchCaseLaw).not.toHaveBeenCalled();
    expect(searchGazette).not.toHaveBeenCalled();
  });
});

describe('risLookupCitation — norm route', () => {
  it('classifies "§ 6 DSG", routes to searchLegislation with the parsed section, and resolves (record + resolution_note + alternatives_count + format() parity)', async () => {
    searchLegislation.mockResolvedValue(parseSearchResponse(fixture('search-brkons-celex.json')));
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const input = risLookupCitation.input.parse({ citation: '§ 6 DSG' });
    const result = await risLookupCitation.handler(input, ctx);
    const today = todayInAustria();

    expect(searchLegislation).toHaveBeenCalledTimes(1);
    expect(searchLegislation.mock.calls[0]?.[0]).toEqual({
      application: 'BrKons',
      inForceAsOf: today,
      pageSize: 100,
      title: 'DSG',
      sectionFrom: '6',
      sectionTo: '6',
      sectionType: 'Paragraph',
    });

    const hit = parseSearchResponse(fixture('search-brkons-celex.json')).hits[0]!;
    const expectedRecord = toLegislationRecord(hit, 'BrKons');
    expect(result.found).toBe(true);
    expect(result.kind).toBe('norm');
    expect(result.record).toEqual(expectedRecord);
    expect(result.record).toMatchObject({ abbreviation: 'DSG' }); // BrKons Abkuerzung (#51)
    expect(result.alternatives_count).toBe(76); // total 77 - the one returned hit
    expect(result.resolution_note).toBe(
      `Resolved via ris_search_legislation (BrKons) — title "DSG", § 6, in force ${today}. 76 more matched — list them with ris_search_legislation title: "DSG", section_from: "6", section_to: "6", section_type: Paragraph, in_force_as_of: "${today}".`,
    );

    const text = (risLookupCitation.format!(result)[0] as { type: 'text'; text: string }).text;
    expect(text).toContain('**found**: true');
    expect(text).toContain('**kind**: norm');
    expect(text).toContain(`**resolution_note**: ${result.resolution_note}`);
    expect(text).toContain('**alternatives_count**: 76');
    expectRecordRendered(text, expectedRecord);
  });

  it('classifies "Art 10 B-VG" as an Artikel citation and returns found:false with normGuidance on a zero-hit resolution (#17)', async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const input = risLookupCitation.input.parse({ citation: 'Art 10 B-VG' });
    const result = await risLookupCitation.handler(input, ctx);
    const today = todayInAustria();

    expect(searchLegislation.mock.calls[0]?.[0]).toEqual({
      application: 'BrKons',
      inForceAsOf: today,
      pageSize: 100,
      title: 'B-VG',
      sectionFrom: '10',
      sectionTo: '10',
      sectionType: 'Artikel',
    });
    // The guidance must label the section with the marker that was parsed and carry
    // section_type into the retry recipe — a recipe without it defaults to Paragraph and
    // searches § 10 instead of Artikel 10, returning zero even when the Artikel exists.
    expect(result).toEqual({
      found: false,
      kind: 'norm',
      guidance: `No document for B-VG Art 10 in force on ${today}. If the provision existed at another time, retry ris_search_legislation with title: 'B-VG', section_from/to: '10', section_type: 'Artikel', include_all_versions: true. If the abbreviation is uncertain, search ris_search_legislation title: 'B-VG*'. State law resolves only with an explicit state hint.`,
    });
  });

  it('carries the Artikel retry recipe back into ris_search_legislation verbatim — the recipe reproduces the filter the lookup used (#17)', async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const result = await risLookupCitation.handler(
      risLookupCitation.input.parse({ citation: 'Art 10 B-VG', in_force_as_of: '1910-01-01' }),
      ctx,
    );
    const lookupFilter = searchLegislation.mock.calls[0]?.[0] as {
      sectionFrom: string;
      sectionTo: string;
      sectionType: string;
      title: string;
    };

    // Parse the recipe out of the guidance prose, then feed it through the search tool's own
    // input schema — what an agent following the guidance verbatim would send.
    const recipe = /retry ris_search_legislation with (.+?)\. If the abbreviation/.exec(
      result.guidance ?? '',
    )?.[1];
    expect(recipe).toBeDefined();
    const field = (name: string): string | undefined =>
      new RegExp(`${name}: '([^']+)'`).exec(recipe ?? '')?.[1];

    const retryInput = risSearchLegislation.input.parse({
      title: field('title'),
      section_from: field('section_from/to'),
      section_to: field('section_from/to'),
      section_type: field('section_type'),
      include_all_versions: true,
    });
    expect(retryInput.section_type).toBe('Artikel');
    expect(retryInput.title).toBe(lookupFilter.title);
    expect(retryInput.section_from).toBe(lookupFilter.sectionFrom);
    expect(retryInput.section_type).toBe(lookupFilter.sectionType);
  });

  it('classifies a bare abbreviation "ABGB" with no section — the zero-hit guidance omits the section clause', async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const input = risLookupCitation.input.parse({ citation: 'ABGB' });
    const result = await risLookupCitation.handler(input, ctx);
    const today = todayInAustria();

    expect(searchLegislation.mock.calls[0]?.[0]).toEqual({
      application: 'BrKons',
      inForceAsOf: today,
      pageSize: 100,
      title: 'ABGB',
    });
    expect(result).toEqual({
      found: false,
      kind: 'norm',
      guidance: `No document for ABGB in force on ${today}. If the provision existed at another time, retry ris_search_legislation with title: 'ABGB', include_all_versions: true. If the abbreviation is uncertain, search ris_search_legislation title: 'ABGB*'. State law resolves only with an explicit state hint.`,
    });
  });

  it('applies a state hint by switching the application to LrKons and passing state through', async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const input = risLookupCitation.input.parse({ citation: '§ 16 ABGB', state: 'wien' });
    await risLookupCitation.handler(input, ctx);
    const today = todayInAustria();

    expect(searchLegislation.mock.calls[0]?.[0]).toEqual({
      application: 'LrKons',
      inForceAsOf: today,
      pageSize: 100,
      title: 'ABGB',
      sectionFrom: '16',
      sectionTo: '16',
      sectionType: 'Paragraph',
      state: 'wien',
    });
  });

  it('a state-law miss keeps the state in both retries, which otherwise search federal law', async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    const result = await lookup({ citation: '§ 16 ABGB', state: 'wien' });
    expect(result).toEqual({
      found: false,
      kind: 'norm',
      guidance: `No document for ABGB § 16 in force on ${todayInAustria()}. If the provision existed at another time, retry ris_search_legislation with title: 'ABGB', section_from/to: '16', section_type: 'Paragraph', scope: 'wien', include_all_versions: true. If the abbreviation is uncertain, search ris_search_legislation title: 'ABGB*', scope: 'wien'.`,
    });
    const recipe = /retry ris_search_legislation with (.+?)\. If the abbreviation/.exec(
      result.guidance ?? '',
    )?.[1];
    const retry = risSearchLegislation.input.parse({
      title: /title: '([^']+)'/.exec(recipe ?? '')?.[1],
      scope: /scope: '([^']+)'/.exec(recipe ?? '')?.[1],
      include_all_versions: true,
    });
    expect(retry.scope).toBe('wien');
  });

  it('resolves to found:false (never throws) when the routed search rejects with ValidationError', async () => {
    searchLegislation.mockRejectedValue(
      validationError("The 'FassungVom' element is invalid.", {}),
    );
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const input = risLookupCitation.input.parse({ citation: '§ 6 DSG' });
    const result = await risLookupCitation.handler(input, ctx);

    expect(searchLegislation).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      found: false,
      kind: 'norm',
      guidance:
        "The legislation filter was rejected. Whether it matches a document is unknown. If the provision existed at another time, retry ris_search_legislation with title: 'DSG', section_from/to: '6', section_type: 'Paragraph', include_all_versions: true. If the abbreviation is uncertain, search ris_search_legislation title: 'DSG*'. State law resolves only with an explicit state hint.",
    });
  });

  it.each([0, 1])(
    'reports only completed searches when a range filter fails after %i misses',
    async (misses) => {
      if (misses) searchLegislation.mockResolvedValueOnce(zeroHits());
      searchLegislation.mockRejectedValueOnce(validationError('RIS rejected the title.', {}));
      const result = await runToolContract(risLookupCitation, {
        citation: '§ 17 Abs 1-3 PrivatstiftungsG',
      });
      expect(searchLegislation).toHaveBeenCalledTimes(misses + 1);
      const { guidance } = risLookupCitation.output.parse(result.structuredContent);
      expect(guidance).toContain('Whether it matches a document is unknown.');
      expect(guidance).toContain('The remainder was not resolved: Abs 1-3.');
      expect(guidance?.includes('Only the first provision was searched.')).toBe(misses > 0);
      expect(readCommonMark(contentText(result))).toContain(guidance);
    },
  );

  it('throws the upstream_error contract when the routed search rejects with ServiceUnavailable', async () => {
    searchLegislation.mockRejectedValue(
      serviceUnavailable('RIS returned a non-JSON response.', {}),
    );
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const input = risLookupCitation.input.parse({ citation: '§ 6 DSG' });
    const err = await captureError(risLookupCitation.handler(input, ctx));
    expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(err.data).toMatchObject({ reason: 'upstream_error', retryable: true });
  });

  it('throws upstream_error, not retryable, when RIS answers the routed search with a redirect loop', async () => {
    searchLegislation.mockRejectedValue(
      serviceUnavailable('RIS at https://data.bka.gv.at answered with a redirect loop.', {
        reason: 'too_many_redirects',
        retryable: false,
      }),
    );
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const input = risLookupCitation.input.parse({ citation: '§ 6 DSG' });
    const err = await captureError(risLookupCitation.handler(input, ctx));
    expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(err.data).toMatchObject({ reason: 'upstream_error', retryable: false });
    expect(err.data?.recovery).toMatchObject({
      hint: expect.stringMatching(/^Retrying will not help/u),
    });
  });

  it('throws the upstream_timeout contract when the routed search hits its deadline', async () => {
    searchLegislation.mockRejectedValue(timeout('fetch GET https://data.bka.gv.at timed out.', {}));
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const input = risLookupCitation.input.parse({ citation: '§ 6 DSG' });
    const err = await captureError(risLookupCitation.handler(input, ctx));
    expect(err.code).toBe(JsonRpcErrorCode.Timeout);
    expect(err.data).toMatchObject({ reason: 'upstream_timeout', retryable: true });
  });

  it.each([
    ['RIS semantic error', validationError("The 'FassungVom' element is invalid.", {})],
    [
      'local request-builder validation',
      validationError('sortBy has no confirmed RIS mapping.', {}),
    ],
  ])(
    'treats a routed-search %s as a failed filter — found: false, not a throw',
    async (_label, rejection) => {
      // The deliberate divergence from the search family: for this tool a rejected
      // deterministic filter means the citation did not resolve, so it must stay a result.
      searchLegislation.mockRejectedValue(rejection);
      const ctx = createMockContext({ errors: risLookupCitation.errors });
      const input = risLookupCitation.input.parse({ citation: '§ 6 DSG' });
      const result = await risLookupCitation.handler(input, ctx);
      expect(result.found).toBe(false);
    },
  );
});

describe('risLookupCitation — in_force_as_of validation (#14)', () => {
  it('rejects an impossible calendar date at the input schema, so it never becomes a citation miss', () => {
    // The reported failure: "2026-99-99" matched the old shape-only pattern, went upstream, and
    // RIS's rejection was converted to found:false — telling the caller the provision does not
    // exist on that date rather than that the date is not a date.
    const parsed = risLookupCitation.input.safeParse({
      citation: '§ 1 DSG',
      in_force_as_of: '2026-99-99',
    });
    expect(parsed.success).toBe(false);
    expect(searchLegislation).not.toHaveBeenCalled();
  });

  it('still resolves the same citation with a real date — the control the report compares against', async () => {
    searchLegislation.mockResolvedValue(parseSearchResponse(fixture('search-brkons-celex.json')));
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const input = risLookupCitation.input.parse({
      citation: '§ 1 DSG',
      in_force_as_of: '2026-07-26',
    });
    const result = await risLookupCitation.handler(input, ctx);

    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({ inForceAsOf: '2026-07-26' });
    expect(result.found).toBe(true);
  });

  it('accepts a leap day', () => {
    expect(
      risLookupCitation.input.safeParse({ citation: '§ 1 DSG', in_force_as_of: '2024-02-29' })
        .success,
    ).toBe(true);
  });

  it('keeps found:false for a valid-but-unresolvable citation — the meaning the tool description promises', async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const input = risLookupCitation.input.parse({
      citation: '§ 9999 NichtExistierendesGesetz',
      in_force_as_of: '2026-07-26',
    });
    const result = await risLookupCitation.handler(input, ctx);

    expect(result.found).toBe(false);
    expect(result.kind).toBe('norm');
    expect(result.guidance).toContain('No document for NichtExistierendesGesetz § 9999');
  });

  it('rejects court: normenliste at the input schema — a norm index carries no case numbers', () => {
    // The other route by which an input error reached found:false. normenliste indexes norms,
    // so the request builder rejects a Geschäftszahl filter there with a ValidationError, which
    // runSearch maps to null — surfacing "No decision for '…' in Normenliste. Pass court
    // explicitly if known" for a court hint the caller had already passed explicitly.
    const parsed = risLookupCitation.input.safeParse({
      citation: 'Ro 2026/03/0016',
      court: 'normenliste',
    });
    expect(parsed.success).toBe(false);
    expect(searchCaseLaw).not.toHaveBeenCalled();
  });

  it('still accepts every other court as a hint', () => {
    for (const { code } of RIS_COURTS.filter((court) => court.code !== 'normenliste')) {
      expect(
        risLookupCitation.input.safeParse({ citation: 'Ro 2026/03/0016', court: code }).success,
        `court: ${code} should be accepted`,
      ).toBe(true);
    }
  });
});

describe('risLookupCitation — abbreviation-first norm citations (#5)', () => {
  // The abbreviation-first shape ("DSG §1") is what ris_search_case_law emits in `norms_cited`;
  // parsing it lets a cited norm round-trip straight back into lookup. Each row is [citation,
  // expected title, expected section, expected sectionType] — the parser anchors on the
  // §/Artikel marker, so the abbreviation (before the marker) is the search title and any trailing
  // sub-provision (Abs / Z / lit) is dropped. The fixture rows are verbatim norms_cited strings
  // lifted from the two search fixtures (asserted real below). The issue's DSGVO rows name an EU
  // act RIS does not consolidate, so they are decided offline instead (#67 suite below).
  const CASES: ReadonlyArray<[string, string, string, 'Paragraph' | 'Artikel']> = [
    // The Austrian shapes from the issue.
    ['DSG §1', 'DSG', '1', 'Paragraph'],
    ['DSG § 1', 'DSG', '1', 'Paragraph'],
    ['DSG §24', 'DSG', '24', 'Paragraph'],
    // The dominant real shape — a trailing sub-provision stripped back to the core norm.
    ['DSG §22 Abs1', 'DSG', '22', 'Paragraph'],
    // Multi-token abbreviations (hyphen, embedded year) — anchored on the marker, not whitespace.
    ['B-VG Art7', 'B-VG', '7', 'Artikel'],
    ['TKG 2021 §5', 'TKG 2021', '5', 'Paragraph'],
    // Verbatim norms_cited strings from the two search fixtures.
    ['VfGG §7 Abs2', 'VfGG', '7', 'Paragraph'],
    ['B-VG Art139 Abs1 Z2', 'B-VG', '139', 'Artikel'],
    ['BienenseuchenG §3a', 'BienenseuchenG', '3a', 'Paragraph'],
    ['EMRK Art8', 'EMRK', '8', 'Artikel'],
    ['FremdenpolizeiG 2005 §26', 'FremdenpolizeiG 2005', '26', 'Paragraph'],
    // A terminal ";" (every VwGH entry of 1995–96 and 2005–06 ends in one), or a "." or ","
    // right after the section number or a sub-provision, is dropped (#73).
    ['AbgEO §53;', 'AbgEO', '53', 'Paragraph'],
    ['AAV §46 Abs6;', 'AAV', '46', 'Paragraph'],
    ['DSG §1.', 'DSG', '1', 'Paragraph'],
    ['B-VG Art7,', 'B-VG', '7', 'Artikel'],
    // A parenthesized sub-provision attached to the section number (#73).
    ['DSG §6(1)', 'DSG', '6', 'Paragraph'],
    ['DSG §6(1a).', 'DSG', '6', 'Paragraph'],
    ['B-VG Art 6(1)', 'B-VG', '6', 'Artikel'],
    // Any sub-provision attached to the section number, the first four verbatim from norms_cited;
    // an uppercase sub-provision keyword never joins the section as its letter (#76).
    ['VfGG §7Abs2', 'VfGG', '7', 'Paragraph'],
    ['DSG 2000 §27Abs1 Z2;', 'DSG 2000', '27', 'Paragraph'],
    ['IPRG §4Abs.1', 'IPRG', '4', 'Paragraph'],
    ['B-VG Art140Abs1 Z1 litd', 'B-VG', '140', 'Artikel'],
    ['ABGB §1330Abs1', 'ABGB', '1330', 'Paragraph'],
    ['DSG §4Z2', 'DSG', '4', 'Paragraph'],
    ['DSG §4lit.a', 'DSG', '4', 'Paragraph'],
    ['GEG §7Satz3', 'GEG', '7', 'Paragraph'],
    ['DSG §6Abs1(2)Z3.', 'DSG', '6', 'Paragraph'],
    ['DSG §6abs1abs2litbsatz3', 'DSG', '6', 'Paragraph'],
    ['DSG §6aAbs1blitccZ3', 'DSG', '6a', 'Paragraph'],
    ['B-VG Art6(1)Abs2Z3', 'B-VG', '6', 'Artikel'],
    ['Vertrag Art3bis Art7Abs1', 'Vertrag Art3bis', '7', 'Artikel'],
    ['BienenseuchenG §3aAbs1', 'BienenseuchenG', '3a', 'Paragraph'],
    // A spaced letter joins the section only in lowercase: "Z 2" and an OGH index letter
    // ("ABGB §1330 A") do not; a compact letter does unless it opens a sub-provision (#73).
    ['DSG §4 Z 2', 'DSG', '4', 'Paragraph'],
    ['B-VG Art 6 Z 2', 'B-VG', '6', 'Artikel'],
    ['ABGB §1330 A', 'ABGB', '1330', 'Paragraph'],
    ['ABGB §1330 A;', 'ABGB', '1330', 'Paragraph'],
    ['ABGB §1330A', 'ABGB', '1330A', 'Paragraph'],
    ['ZPO §448 b', 'ZPO', '448b', 'Paragraph'],
    // An ordinal-led abbreviation, with or without a space after the ordinal (#73).
    ['1. COVID-19-JuBG §1', '1. COVID-19-JuBG', '1', 'Paragraph'],
    ['7.ZPMRK Art4', '7.ZPMRK', '4', 'Artikel'],
    // A month word that runs on into a longer word, or a hyphenated one, is part of a title (#73).
    ['5. Maiverordnung §2', '5. Maiverordnung', '2', 'Paragraph'],
    ['1. Mai-Gesetz §2', '1. Mai-Gesetz', '2', 'Paragraph'],
    ['3. Julius-Raab-G §1', '3. Julius-Raab-G', '1', 'Paragraph'],
  ];

  it.each(CASES)(
    'parses "%s" to a norm and routes to searchLegislation with { title: "%s", section: "%s" }',
    async (citation, title, section, sectionType) => {
      searchLegislation.mockResolvedValue(parseSearchResponse(fixture('search-brkons-celex.json')));
      const ctx = createMockContext({ errors: risLookupCitation.errors });
      const input = risLookupCitation.input.parse({ citation });
      const result = await risLookupCitation.handler(input, ctx);
      const today = todayInAustria();

      expect(searchLegislation).toHaveBeenCalledTimes(1);
      expect(searchLegislation.mock.calls[0]?.[0]).toEqual({
        application: 'BrKons',
        inForceAsOf: today,
        pageSize: 100,
        title,
        sectionFrom: section,
        sectionTo: section,
        sectionType,
      });
      expect(result.found).toBe(true);
      expect(result.kind).toBe('norm');
    },
  );

  it('resolves an abbreviation-first citation under an explicit kind: "norm" (the case the live review reported as found:false)', async () => {
    searchLegislation.mockResolvedValue(parseSearchResponse(fixture('search-brkons-celex.json')));
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const input = risLookupCitation.input.parse({ citation: 'DSG §1', kind: 'norm' });
    const result = await risLookupCitation.handler(input, ctx);

    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      title: 'DSG',
      sectionFrom: '1',
      sectionTo: '1',
      sectionType: 'Paragraph',
    });
    expect(result.found).toBe(true);
  });

  it('parses order-independently — "DSG §1" and "§ 1 DSG" yield identical searchLegislation params (section-first regression intact)', async () => {
    searchLegislation.mockResolvedValue(parseSearchResponse(fixture('search-brkons-celex.json')));
    const ctx = createMockContext({ errors: risLookupCitation.errors });

    await risLookupCitation.handler(risLookupCitation.input.parse({ citation: 'DSG §1' }), ctx);
    await risLookupCitation.handler(risLookupCitation.input.parse({ citation: '§ 1 DSG' }), ctx);

    const abbrevFirst = searchLegislation.mock.calls[0]?.[0];
    const sectionFirst = searchLegislation.mock.calls[1]?.[0];
    expect(abbrevFirst).toMatchObject({ title: 'DSG', sectionFrom: '1', sectionType: 'Paragraph' });
    expect(sectionFirst).toEqual(abbrevFirst);
  });

  it('confirms the fixture test inputs are verbatim norms_cited strings the search fixtures actually emit', () => {
    const vfgh = JSON.stringify(fixture('search-vfgh.json'));
    const gz = JSON.stringify(fixture('search-gz-array.json'));
    expect(vfgh).toContain('VfGG §7 Abs2');
    expect(vfgh).toContain('B-VG Art139 Abs1 Z2');
    expect(vfgh).toContain('BienenseuchenG §3a');
    expect(gz).toContain('EMRK Art8');
    expect(gz).toContain('FremdenpolizeiG 2005 §26');
  });
});

describe('risLookupCitation — gazette route', () => {
  it('routes a current-era federal citation to BgblAuth with the Roman-numeral part, and returns gazetteGuidance on a zero-hit resolution', async () => {
    searchGazette.mockResolvedValue(zeroHits());
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const input = risLookupCitation.input.parse({ citation: 'BGBl. I Nr. 171/2026' });
    const result = await risLookupCitation.handler(input, ctx);

    expect(searchGazette.mock.calls[0]?.[0]).toEqual({
      application: 'BgblAuth',
      number: '171/2026',
      part: 'part1',
    });
    expect(result).toEqual({
      found: false,
      kind: 'gazette',
      guidance:
        'No gazette entry for 171/2026 in BgblAuth. Part I was applied as a filter — verify it and the year against the cite. Browse the surrounding range with ris_search_gazette published_from/published_to to find the actual number.',
    });
  });

  it('routes a pre-2004 federal citation to BgblPdf', async () => {
    searchGazette.mockResolvedValue(zeroHits());
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const input = risLookupCitation.input.parse({ citation: 'BGBl. I Nr. 165/1999' });
    const result = await risLookupCitation.handler(input, ctx);

    expect(searchGazette.mock.calls[0]?.[0]).toEqual({
      application: 'BgblPdf',
      number: '165/1999',
      part: 'part1',
    });
    expect(result).toEqual({
      found: false,
      kind: 'gazette',
      guidance:
        'No gazette entry for 165/1999 in BgblPdf. Part I was applied as a filter — verify it and the year against the cite. Parts I/II/III exist only from 1997; ris_search_gazette takes part: pre_1997 for an earlier issue. Browse the surrounding range with ris_search_gazette published_from/published_to to find the actual number.',
    });
  });

  it('routes an imperial citation to BgblAlt regardless of year, and resolves (record + resolution_note + alternatives_count + format() parity)', async () => {
    // search-bgblalt.json is a 1940 page of the Gesetzblatt für das Land Österreich (GBlÖ).
    searchGazette.mockResolvedValue(parseSearchResponse(fixture('search-bgblalt.json')));
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const input = risLookupCitation.input.parse({ citation: 'GBlÖ Nr. 49/1940' });
    const result = await risLookupCitation.handler(input, ctx);

    expect(searchGazette.mock.calls[0]?.[0]).toEqual({
      application: 'BgblAlt',
      number: '49/1940',
    });

    const hit = parseSearchResponse(fixture('search-bgblalt.json')).hits[0]!;
    const expectedRecord = toGazetteRecord(hit, 'BgblAlt');
    expect(result.found).toBe(true);
    expect(result.kind).toBe('gazette');
    expect(result.record).toEqual(expectedRecord);
    expect(result.alternatives_count).toBe(28546); // total 28547 - the one returned hit
    expect(result.resolution_note).toBe(
      'Resolved via ris_search_gazette (BgblAlt) — number "49/1940". 28546 more matched — list them with ris_search_gazette number: "49/1940".',
    );

    const text = (risLookupCitation.format!(result)[0] as { type: 'text'; text: string }).text;
    expectRecordRendered(text, expectedRecord);
  });

  it('requires a state hint for an LGBl citation — returns found:false without calling the service when the hint is missing', async () => {
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const input = risLookupCitation.input.parse({ citation: 'LGBl. Nr. 61/2026' });
    const result = await risLookupCitation.handler(input, ctx);

    expect(result).toEqual({
      found: false,
      kind: 'gazette',
      guidance:
        'Cannot resolve LGBl. Nr. 61/2026 without a state — each of the nine Bundesländer keeps its own Landesgesetzblatt, so nothing was searched. Set state to the issuing Bundesland and retry; codes: ris_list_reference topic states.',
    });
    expect(searchGazette).not.toHaveBeenCalled();
  });

  it('routes an LGBl citation with a state hint to LgblAuth, passing state through, and resolves (record + resolution_note + alternatives_count + format() parity)', async () => {
    searchGazette.mockResolvedValue(parseSearchResponse(fixture('search-lgblauth.json')));
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const input = risLookupCitation.input.parse({
      citation: 'LGBl. Nr. 62/2026',
      state: 'salzburg',
    });
    const result = await risLookupCitation.handler(input, ctx);

    expect(searchGazette.mock.calls[0]?.[0]).toEqual({
      application: 'LgblAuth',
      number: '62/2026',
      state: 'salzburg',
    });

    const hit = parseSearchResponse(fixture('search-lgblauth.json')).hits[0]!;
    const expectedRecord = toGazetteRecord(hit, 'LgblAuth');
    expect(result.found).toBe(true);
    expect(result.record).toEqual(expectedRecord);
    expect(result.alternatives_count).toBe(11838); // total 11839 - the one returned hit
    expect(result.resolution_note).toBe(
      'Resolved via ris_search_gazette (LgblAuth) — number "62/2026", scope: salzburg. 11838 more matched — list them with ris_search_gazette number: "62/2026", scope: salzburg.',
    );

    const text = (risLookupCitation.format!(result)[0] as { type: 'text'; text: string }).text;
    expectRecordRendered(text, expectedRecord);
  });

  it('carries the gazette CELEX list on a resolved BgblAuth record, in both surfaces (#55)', async () => {
    searchGazette.mockResolvedValue(parseSearchResponse(fixture('search-bgblauth-celex.json')));
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const result = await risLookupCitation.handler(
      risLookupCitation.input.parse({ citation: 'BGBl. I Nr. 8/2026' }),
      ctx,
    );
    const seven = [
      '32019L0633',
      '32019L1161',
      '32022L2041',
      '32022L2381',
      '32023L0970',
      '32023L1791',
      '32024L1760',
    ];
    const parsed = risLookupCitation.output.parse(result);
    expect(parsed.record).toMatchObject({
      document_number: 'BGBLA_2026_I_8',
      celex_references: seven,
    });
    const text = (risLookupCitation.format!(result)[0] as { type: 'text'; text: string }).text;
    expect(text).toContain(`**celex_references**: ${seven.join(', ')}`);
  });

  it('keeps a stray state hint out of a federal resolution_note — only the state series ever took it', async () => {
    searchGazette.mockResolvedValue(parseSearchResponse(fixture('search-bgblauth-2004-01.json')));
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const result = await risLookupCitation.handler(
      risLookupCitation.input.parse({ citation: 'BGBl. I Nr. 171/2026', state: 'tirol' }),
      ctx,
    );

    expect(searchGazette.mock.calls[0]?.[0]).not.toHaveProperty('state');
    expect(result.resolution_note).toContain('(BgblAuth)');
    expect(result.resolution_note).not.toContain('scope:');
  });

  it('classifies as gazette by keyword but returns found:false when the citation has no extractable number', async () => {
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const input = risLookupCitation.input.parse({ citation: 'BGBl. ohne Nummer' });
    const result = await risLookupCitation.handler(input, ctx);

    expect(result).toEqual({
      found: false,
      kind: 'gazette',
      guidance:
        "Could not read a gazette number from 'BGBl. ohne Nummer'. A gazette citation needs a number and a year — 'BGBl. I Nr. 165/1999', 'BGBl. I 1999 Nr. 165', 'BGBl. Nr. 194/1961', 'RGBl. Nr. 189/1902', or 'LGBl. Nr. 61/2026' with a state hint. Formats: ris_list_reference topic citation_formats. To search without a number, browse with ris_search_gazette published_from/published_to.",
    });
    expect(searchGazette).not.toHaveBeenCalled();
  });
});

describe('risLookupCitation — state gazette legacy-series fallback (#27)', () => {
  it('probes the legacy Lgbl series after a zero-hit LgblAuth resolution and resolves a pre-e-Recht citation there', async () => {
    searchGazette
      .mockResolvedValueOnce(zeroHits())
      .mockResolvedValueOnce(parseSearchResponse(fixture('search-lgblauth.json')));
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const input = risLookupCitation.input.parse({
      citation: 'LGBl. Nr. 158/2013',
      state: 'tirol',
    });
    const result = await risLookupCitation.handler(input, ctx);

    expect(searchGazette).toHaveBeenCalledTimes(2);
    expect(searchGazette.mock.calls[0]?.[0]).toEqual({
      application: 'LgblAuth',
      number: '158/2013',
      state: 'tirol',
    });
    expect(searchGazette.mock.calls[1]?.[0]).toEqual({
      application: 'Lgbl',
      number: '158/2013',
      state: 'tirol',
    });

    const hit = parseSearchResponse(fixture('search-lgblauth.json')).hits[0]!;
    expect(result.found).toBe(true);
    expect(result.kind).toBe('gazette');
    // The record is mapped against the application that actually served it — not the primary,
    // nor the hit's own Technisch.Applikation, which is LgblAuth in this capture.
    expect(hit.application).toBe('LgblAuth');
    expect(result.record).toMatchObject({ application: 'Lgbl' });
    expect(result.record).toEqual(toGazetteRecord(hit, 'Lgbl'));
    expect(result.resolution_note).toBe(
      'Resolved via ris_search_gazette (Lgbl) — number "158/2013", scope: tirol, state_era: legacy. 11838 more matched — list them with ris_search_gazette number: "158/2013", scope: tirol, state_era: legacy.',
    );
  });

  it('surfaces an upstream failure on the first probe instead of falling through to a clean miss', async () => {
    searchGazette
      .mockRejectedValueOnce(serviceUnavailable('RIS returned an HTML error page.', {}))
      .mockResolvedValueOnce(parseSearchResponse(fixture('search-lgblauth.json')));
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const err = await captureError(
      risLookupCitation.handler(
        risLookupCitation.input.parse({ citation: 'LGBl. Nr. 158/2013', state: 'tirol' }),
        ctx,
      ),
    );

    // The legacy probe must never run on a degraded upstream — a Lgbl hit would report the
    // wrong series, and a Lgbl miss would report "both were searched" when one never answered.
    expect(searchGazette).toHaveBeenCalledTimes(1);
    expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(err.data).toMatchObject({ reason: 'upstream_error', retryable: true });
  });

  it('stops at LgblAuth when the citation resolves there — no legacy probe for a post-switch number', async () => {
    searchGazette.mockResolvedValue(parseSearchResponse(fixture('search-lgblauth.json')));
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const result = await risLookupCitation.handler(
      risLookupCitation.input.parse({ citation: 'LGBl. Nr. 1/2014', state: 'tirol' }),
      ctx,
    );

    expect(searchGazette).toHaveBeenCalledTimes(1);
    expect(result.resolution_note).toContain('(LgblAuth)');
    expect(result.resolution_note).toContain('scope: tirol');
    expect(result.resolution_note).not.toContain('state_era: legacy');
  });

  it('does not probe a legacy series for Wien, which is carried in neither, and says so', async () => {
    searchGazette.mockResolvedValue(zeroHits());
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const result = await risLookupCitation.handler(
      risLookupCitation.input.parse({ citation: 'LGBl. Nr. 12/1990', state: 'wien' }),
      ctx,
    );

    expect(searchGazette).toHaveBeenCalledTimes(1);
    expect(searchGazette.mock.calls[0]?.[0]).toMatchObject({ application: 'LgblAuth' });
    expect(result.found).toBe(false);
    expect(result.guidance).toContain('Wien is carried in neither legacy series');
    expect(result.guidance).not.toContain('state_era: legacy');
  });

  it('does not probe LgblNO for Niederösterreich — it carries no number param — and routes the caller to it by another key', async () => {
    searchGazette.mockResolvedValue(zeroHits());
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const result = await risLookupCitation.handler(
      risLookupCitation.input.parse({
        citation: 'LGBl. Nr. 12/1990',
        state: 'niederoesterreich',
      }),
      ctx,
    );

    expect(searchGazette).toHaveBeenCalledTimes(1);
    expect(searchGazette.mock.calls[0]?.[0]).toMatchObject({ application: 'LgblAuth' });
    expect(result.guidance).toContain('Gliederungszahl');
    expect(result.guidance).toContain('state_era: legacy');
  });

  it('names systematic_number on both surfaces when a Niederösterreich citation misses', async () => {
    searchGazette.mockResolvedValue(zeroHits());
    const result = await runToolContract(risLookupCitation, {
      citation: 'LGBl. Nr. 61/2010',
      state: 'niederoesterreich',
    });

    expect(searchGazette).toHaveBeenCalledExactlyOnceWith(
      { application: 'LgblAuth', number: '61/2010', state: 'niederoesterreich' },
      expect.anything(),
      expect.anything(),
    );
    expect(result.structuredContent).toMatchObject({
      found: false,
      guidance: expect.stringContaining('systematic_number'),
      kind: 'gazette',
    });
    expect(contentText(result)).toContain('systematic_number');
  });
});

describe('risLookupCitation — a resolved gazette names its application (#105)', () => {
  it('names BgblPdf on a federal record, on both surfaces', async () => {
    searchGazette.mockResolvedValue(page('search-bgblpdf-celex.json'));
    const result = await runToolContract(risLookupCitation, { citation: 'BGBl. I Nr. 165/1999' });
    expect(result.isError).not.toBe(true);
    expect(searchGazette.mock.calls[0]?.[0]).toMatchObject({ application: 'BgblPdf' });
    expect(result.structuredContent).toMatchObject({
      found: true,
      kind: 'gazette',
      record: { application: 'BgblPdf' },
    });
    expect(contentText(result)).toContain('**application**: BgblPdf');
  });

  it('names Lgbl on a record the legacy-series probe resolved, on both surfaces', async () => {
    // search-lgblauth.json stands in for the Lgbl page: the record must name the application
    // that served it, never the hit's own Technisch.Applikation.
    searchGazette
      .mockResolvedValueOnce(zeroHits())
      .mockResolvedValueOnce(page('search-lgblauth.json'));
    const result = await runToolContract(risLookupCitation, {
      citation: 'LGBl.Nr. 32/2012',
      state: 'oberoesterreich',
    });
    expect(result.isError).not.toBe(true);
    expect(searchGazette.mock.calls.at(-1)?.[0]).toMatchObject({ application: 'Lgbl' });
    expect(result.structuredContent).toMatchObject({
      found: true,
      kind: 'gazette',
      record: { application: 'Lgbl' },
    });
    expect(contentText(result)).toContain('**application**: Lgbl');
  });
});

describe('risLookupCitation — a norm record carries its gazette cites (#109)', () => {
  it('carries original_gazette, latest_change_gazette, and latest_change_relation, on both surfaces', async () => {
    searchLegislation.mockResolvedValue(page('search-brkons-celex.json'));
    const result = await runToolContract(risLookupCitation, { citation: 'DSG' });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      found: true,
      kind: 'norm',
      record: {
        document_number: 'NOR40262691',
        latest_change_gazette: 'BGBl. I Nr. 70/2024',
        latest_change_relation: 'zuletzt geändert durch',
        original_gazette: 'BGBl. I Nr. 165/1999',
      },
    });
    const text = contentText(result);
    expect(text).toContain('**original_gazette**: BGBl. I Nr. 165/1999');
    expect(text).toContain('**latest_change_gazette**: BGBl. I Nr. 70/2024');
    expect(text).toContain('**latest_change_relation**: zuletzt geändert durch');
  });

  it('leaves RIS’s placeholder relation out of a norm record, never defaulting a latest change', async () => {
    searchLegislation.mockResolvedValue(page('search-brkons-bvwgg-section-1.json'));
    const result = await runToolContract(risLookupCitation, { citation: '§ 1 BVwGG' });
    expect(result.isError).not.toBe(true);
    const { record } = result.structuredContent as { record: Record<string, unknown> };
    expect(record).toMatchObject({
      document_number: 'NOR40146336',
      original_gazette: 'BGBl. I Nr. 10/2013',
    });
    expect(record).not.toHaveProperty('latest_change_gazette');
    expect(record).not.toHaveProperty('latest_change_relation');
    expect(contentText(result)).not.toContain('latest_change');
  });
});

describe('risLookupCitation — gazette miss guidance is composed per route (#28)', () => {
  /**
   * Every route's guidance, gathered once. The point of the fix is which hints are ABSENT
   * per route — one shared string carried all of them everywhere, so three of the four
   * routes were told to do something they could not act on.
   */
  async function guidanceFor(input: Record<string, unknown>): Promise<string> {
    searchGazette.mockResolvedValue(zeroHits());
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const result = await risLookupCitation.handler(risLookupCitation.input.parse(input), ctx);
    searchGazette.mockReset();
    expect(result.guidance).toBeDefined();
    return result.guidance as string;
  }

  it('drops the state-hint sentence from every federal route', async () => {
    for (const citation of ['BGBl. I Nr. 99999/2026', 'BGBl. Nr. 99999/1961', 'RGBl. Nr. 9/1902']) {
      const guidance = await guidanceFor({ citation });
      expect(guidance, citation).not.toContain('state hint');
      expect(guidance, citation).not.toContain('State gazettes');
    }
  });

  it('drops the part sentence from BgblAlt and names its window and the 1941–1944 gap instead', async () => {
    const guidance = await guidanceFor({ citation: 'RGBl. Nr. 189/1902' });
    expect(guidance).toContain('1848–1940');
    expect(guidance).toContain('1941–1944');
    expect(guidance).toContain('carries no part split');
    expect(guidance).not.toContain('Part I');
    expect(guidance).not.toContain('part: pre_1997');
  });

  it('tells a federal caller whether a part filter was actually applied', async () => {
    expect(await guidanceFor({ citation: 'BGBl. I Nr. 99999/2026' })).toContain(
      'Part I was applied as a filter',
    );
    expect(await guidanceFor({ citation: 'BGBl. Nr. 99999/2026' })).toContain(
      'No part filter was applied',
    );
  });

  it('drops both the state-hint and part sentences from a state route that already has its hint', async () => {
    const guidance = await guidanceFor({ citation: 'LGBl. Nr. 999/2026', state: 'tirol' });
    expect(guidance).not.toContain('state hint');
    expect(guidance).not.toContain('part');
    expect(guidance).toContain('ris_search_gazette scope: tirol');
    expect(guidance).toContain('state_era: legacy');
  });

  it('keeps the state-hint sentence for the one route it belongs to, and drops the part sentence there too', async () => {
    const guidance = await guidanceFor({ citation: 'LGBl. Nr. 999/2026' });
    expect(guidance).toContain('Set state to the issuing Bundesland');
    expect(guidance).toContain('ris_list_reference topic states');
    expect(guidance).not.toContain('part');
  });
});

describe('risLookupCitation — a two-cite gazette string resolves by its first cite and names the rest (#106)', () => {
  /** The sentence naming the later cites, as the norm route names a comma-joined entry's rest. */
  const ALSO = (...cites: string[]) =>
    ` The entry also cites ${cites.length > 1 ? `${cites.slice(0, -1).join(', ')} and ${cites.at(-1)}` : cites[0]} — look ${cites.length === 1 ? 'it' : 'each'} up as its own citation.`;

  /** Resolve the first cite alone against the same page — what the string must equal, plus ALSO. */
  async function alone(citation: string, fixtureName: string | null) {
    searchGazette.mockReset();
    searchGazette.mockResolvedValue(fixtureName === null ? zeroHits() : page(fixtureName));
    const result = await lookup({ citation });
    searchGazette.mockReset();
    return result;
  }

  // [string, captured page for its first cite, params sent, document, the first cite alone, the later cite named]
  it.each([
    [
      'BGBl. I Nr. 165/1999 zuletzt geändert durch BGBl. I Nr. 51/2012',
      'search-bgblpdf-165-1999-part1.json',
      { application: 'BgblPdf', number: '165/1999', part: 'part1' },
      '1999_165_1',
      'BGBl. I Nr. 165/1999',
      'BGBl. I Nr. 51/2012 (zuletzt geändert durch)',
    ],
    // A partless pre-1997 original: the change cite's part is no filter on it.
    [
      'BGBl. Nr. 267/1967 zuletzt geändert durch BGBl. I Nr. 17/2026',
      'search-bgblpdf-267-1967.json',
      { application: 'BgblPdf', number: '267/1967' },
      '1967_267_0',
      'BGBl. Nr. 267/1967',
      'BGBl. I Nr. 17/2026 (zuletzt geändert durch)',
    ],
    // The B-VG's own promulgation: the change cite's series is no filter on it.
    [
      'BGBl. Nr. 1/1930 zuletzt geändert durch StGBl. Nr. 4/1945',
      'search-bgblalt-1-1930.json',
      { application: 'BgblAlt', number: '1/1930' },
      'bgb1930_0001_00001',
      'BGBl. Nr. 1/1930',
      'StGBl. Nr. 4/1945 (zuletzt geändert durch)',
    ],
  ])(
    '"%s" searches its first cite alone and names the second',
    async (citation, fixtureName, params, documentNumber, first, later) => {
      const single = await alone(first, fixtureName);
      searchGazette.mockResolvedValue(page(fixtureName));
      const result = await lookup({ citation });
      expect(searchGazette).toHaveBeenCalledTimes(1);
      expect(searchGazette.mock.calls[0]?.[0]).toEqual(params);
      expect(documentNumberOf(result)).toBe(documentNumber);
      expect(single.found).toBe(true);
      expect(result).toEqual({
        ...single,
        resolution_note: `${single.resolution_note}${ALSO(later)}`,
      });
    },
  );

  it('ends the note "… part 1." plus the sentence for the DSG 2000 promulgation, on both surfaces', async () => {
    searchGazette.mockResolvedValue(page('search-bgblpdf-165-1999-part1.json'));
    const result = await runToolContract(risLookupCitation, {
      citation: 'BGBl. I Nr. 165/1999 zuletzt geändert durch BGBl. I Nr. 51/2012',
    });
    const note =
      'Resolved via ris_search_gazette (BgblPdf) — number "165/1999", part 1. The entry also cites BGBl. I Nr. 51/2012 (zuletzt geändert durch) — look it up as its own citation.';
    expect(result.structuredContent).toMatchObject({
      found: true,
      kind: 'gazette',
      resolution_note: note,
    });
    expect(readCommonMark(contentText(result))).toContain(
      `⟨strong⟩resolution_note⟨/strong⟩: ${note}`,
    );
    expectRecordRendered(
      contentText(result),
      (result.structuredContent as { record: object }).record,
    );
  });

  it('keeps a part II change cite off a partless 1996 original', async () => {
    searchGazette.mockResolvedValue(zeroHits());
    const result = await lookup({
      citation: 'BGBl. Nr. 577/1996 zuletzt geändert durch BGBl. II Nr. 49/1999',
    });
    expect(searchGazette.mock.calls[0]?.[0]).toEqual({
      application: 'BgblPdf',
      number: '577/1996',
    });
    const single = await alone('BGBl. Nr. 577/1996', null);
    expect(result.guidance).toBe(
      `${single.guidance}${ALSO('BGBl. II Nr. 49/1999 (zuletzt geändert durch)')}`,
    );
  });

  // [string, the first cite as named, the later cite named]
  it.each([
    [
      'ABl.Nr. 52/2006 zuletzt geändert durch BGBl. I Nr. 14/2019',
      'ABl.Nr. 52/2006',
      'BGBl. I Nr. 14/2019 (zuletzt geändert durch)',
    ],
    [
      'dRGBl. I S 653/1936 aufgehoben durch BGBl. Nr. 253/1957',
      'dRGBl. I S 653/1936',
      'BGBl. Nr. 253/1957 (aufgehoben durch)',
    ],
    [
      'GVBlTirVbg.Nr. 47/1900 zuletzt geändert durch BGBl. Nr. 85/1947',
      'GVBlTirVbg.Nr. 47/1900',
      'BGBl. Nr. 85/1947 (zuletzt geändert durch)',
    ],
  ])(
    '"%s" leads with a gazette the lookup does not read: found:false, no request, the later cite named',
    async (citation, first, later) => {
      searchGazette.mockResolvedValue(page('search-bgblauth-2004-01.json'));
      const result = await runToolContract(risLookupCitation, { citation, state: 'vorarlberg' });
      const guidance = `'${first}' is not a gazette citation this lookup reads — it resolves BGBl., RGBl., StGBl., and GBlÖ numbers, and LGBl. numbers with a state hint or a Bundesland suffix (LGBlNÖ, LGBlBgld.) — so nothing was searched.${ALSO(later)}`;
      expect(searchGazette).not.toHaveBeenCalled();
      expect(searchLegislation).not.toHaveBeenCalled();
      expect(result.structuredContent).toEqual({ found: false, kind: 'gazette', guidance });
      expect(readCommonMark(contentText(result))).toBe(
        `⟨strong⟩found⟨/strong⟩: false\n⟨strong⟩kind⟨/strong⟩: gazette\n\n${guidance}`,
      );
    },
  );

  it('a first cite that misses gets today’s miss guidance plus the sentence, the second never searched', async () => {
    const single = await alone('BGBl. Nr. 999/1967', null);
    searchGazette.mockResolvedValue(zeroHits());
    const result = await lookup({
      citation: 'BGBl. Nr. 999/1967 zuletzt geändert durch BGBl. Nr. 51/1991',
    });
    expect(searchGazette).toHaveBeenCalledTimes(1);
    expect(searchGazette.mock.calls[0]?.[0]).toEqual({
      application: 'BgblPdf',
      number: '999/1967',
    });
    expect(single.guidance).toBe(
      'No gazette entry for 999/1967 in BgblPdf. No part filter was applied, so the number or the year is the mismatch. Parts I/II/III exist only from 1997; ris_search_gazette takes part: pre_1997 for an earlier issue. Browse the surrounding range with ris_search_gazette published_from/published_to to find the actual number.',
    );
    expect(result).toEqual({
      found: false,
      kind: 'gazette',
      guidance: `${single.guidance}${ALSO('BGBl. Nr. 51/1991 (zuletzt geändert durch)')}`,
    });
  });

  it('keeps the misspelled "BGBI II 58/2021" law’s params and names its "idF" cite', async () => {
    searchGazette.mockResolvedValue(zeroHits());
    const result = await lookup({
      citation: '4. COVID-19-SchutzmaßnahmenV BGBI II 58/2021 idF BGBl II 111/2021 §2',
    });
    expect(searchGazette.mock.calls[0]?.[0]).toEqual({
      application: 'BgblAuth',
      number: '58/2021',
      part: 'part2',
    });
    expect(result.guidance).toMatch(
      /^No gazette entry for 58\/2021 in BgblAuth\. Part II was applied/,
    );
    expect(result.guidance?.endsWith(ALSO('BGBl II 111/2021 (idF)'))).toBe(true);
  });

  it('names the later cite on a state-hint miss, a format miss, a series miss, and an ambiguity', async () => {
    const needsState = await lookup({
      citation: 'LGBl. Nr. 94/2002 aufgehoben durch BGBl. I Nr. 118/2004',
    });
    expect(needsState.guidance).toBe(
      `Cannot resolve LGBl. Nr. 94/2002 without a state — each of the nine Bundesländer keeps its own Landesgesetzblatt, so nothing was searched. Set state to the issuing Bundesland and retry; codes: ris_list_reference topic states.${ALSO('BGBl. I Nr. 118/2004 (aufgehoben durch)')}`,
    );

    // The first pair reads as no number and year, so the later one is never read in its place.
    const unreadable = 'BGBl. I 24/18 zuletzt geändert durch BGBl. I Nr. 5/2020';
    const format = await lookup({ citation: unreadable });
    expect(format.guidance).toBe(
      `Could not read a gazette number from '${unreadable}'. A gazette citation needs a number and a year — 'BGBl. I Nr. 165/1999', 'BGBl. I 1999 Nr. 165', 'BGBl. Nr. 194/1961', 'RGBl. Nr. 189/1902', or 'LGBl. Nr. 61/2026' with a state hint. Formats: ris_list_reference topic citation_formats. To search without a number, browse with ris_search_gazette published_from/published_to.${ALSO('BGBl. I Nr. 5/2020 (zuletzt geändert durch)')}`,
    );
    expect(searchGazette).not.toHaveBeenCalled();

    const base = page('search-bgblpdf-1-1945.json');
    const stgbl = base.hits.filter((hit) => hit.documentNumber === '1945_1_0');
    searchGazette.mockResolvedValue({ ...base, hits: stgbl, total: stgbl.length });
    const series = await lookup({
      citation: 'BGBl. Nr. 1/1945 wiederverlautbart durch BGBl. Nr. 2/1946',
    });
    expect(series.guidance).toBe(
      `No BGBl. entry for 1/1945 in BgblPdf — number "1/1945" matched only StGBl. Nr. 1/1945, an entry in another gazette series that shares its numbering. Verify the series against the cite; if StGBl. Nr. 1/1945 is the entry meant, retry with that citation. All matches: ris_search_gazette number: "1/1945".${ALSO('BGBl. Nr. 2/1946 (wiederverlautbart durch)')}`,
    );

    // A part I change cite once filtered the partless original to part I alone.
    searchGazette.mockReset().mockResolvedValue(page('search-bgblauth-50-2025.json'));
    const ambiguous = await lookup({
      citation: 'BGBl. Nr. 50/2025 zuletzt geändert durch BGBl. I Nr. 1/2026',
    });
    expect(searchGazette.mock.calls[0]?.[0]).toEqual({
      application: 'BgblAuth',
      number: '50/2025',
    });
    expect(ambiguous.found).toBe(false);
    expect(ambiguous.guidance).toMatch(/^BGBl\. Nr\. 50\/2025 names more than one gazette entry/);
    expect(ambiguous.guidance?.endsWith(ALSO('BGBl. I Nr. 1/2026 (zuletzt geändert durch)'))).toBe(
      true,
    );
  });

  it('puts the sentence after the other-series note and before the "more matched" recipe', async () => {
    searchGazette.mockResolvedValue(page('search-bgblpdf-1-1945.json'));
    const series = await lookup({
      citation: 'StGBl. Nr. 1/1945 zuletzt geändert durch BGBl. Nr. 5/1946',
    });
    expect(series.resolution_note).toBe(
      `Resolved via ris_search_gazette (BgblPdf) — number "1/1945". Number "1/1945" also names BGBl. Nr. 1/1945, an entry in another gazette series that shares its numbering — not an alternative.${ALSO('BGBl. Nr. 5/1946 (zuletzt geändert durch)')}`,
    );

    searchGazette.mockReset().mockResolvedValue(page('search-bgblalt.json'));
    const more = await lookup({ citation: 'GBlÖ Nr. 49/1940 aufgehoben durch BGBl. Nr. 1/1950' });
    expect(more.resolution_note).toBe(
      `Resolved via ris_search_gazette (BgblAlt) — number "49/1940".${ALSO('BGBl. Nr. 1/1950 (aufgehoben durch)')} 28546 more matched — list them with ris_search_gazette number: "49/1940".`,
    );
  });

  // [string, state, the later cites named]
  it.each<[string, string | undefined, string[]]>([
    // Several later cites, each with its own linking words.
    [
      'BGBl. Nr. 999/1930 zuletzt geändert durch StGBl. Nr. 4/1945 und BGBl. Nr. 5/1946',
      undefined,
      ['StGBl. Nr. 4/1945 (zuletzt geändert durch)', 'BGBl. Nr. 5/1946 (und)'],
    ],
    // No linking words between the cites: no parentheses.
    ['LGBl. Nr. 8/2006  LGBl. Nr. 35/2007', 'burgenland', ['LGBl. Nr. 35/2007']],
    // A later organ the lookup does not read is named whole, its words opening in uppercase.
    [
      'LGBl. Nr. 999/2020 zuletzt geändert durch VBl. Tirol Nr. 5/2021',
      'tirol',
      ['VBl. Tirol Nr. 5/2021 (zuletzt geändert durch)'],
    ],
    // An organ opening in lowercase is no linking word.
    [
      'BGBl. Nr. 999/1930 zuletzt geändert durch dRGBl. I S 5/1939',
      undefined,
      ['dRGBl. I S 5/1939 (zuletzt geändert durch)'],
    ],
    // A state organ as the later cite; a separator before the linking words is not one of them.
    [
      'BGBl. Nr. 32/1964, aufgehoben durch LGBlNÖ Nr. 72/2016',
      undefined,
      ['LGBlNÖ Nr. 72/2016 (aufgehoben durch)'],
    ],
    // Nothing after the last pair belongs to it.
    [
      'BGBl. Nr. 999/1975 idF BGBl. Nr. 418/1975 ArtII Abs1',
      undefined,
      ['BGBl. Nr. 418/1975 (idF)'],
    ],
  ])('"%s" (state %s) names %j', async (citation, state, later) => {
    searchGazette.mockResolvedValue(zeroHits());
    const result = await lookup({ citation, ...(state !== undefined && { state }) });
    // Burgenland and Tirol carry a legacy Lgbl series, probed after the LgblAuth miss.
    expect(searchGazette).toHaveBeenCalledTimes(state === undefined ? 1 : 2);
    expect(result.guidance?.endsWith(ALSO(...later))).toBe(true);
  });

  it('advertises the first-cite reading on the tool and in citation_formats', () => {
    const gazette = RIS_CITATION_FORMATS.find((format) => format.kind === 'gazette');
    for (const surface of [risLookupCitation.description, gazette?.description ?? '']) {
      expect(surface).toContain('"BGBl. Nr. 267/1967 zuletzt geändert durch BGBl. I Nr. 17/2026"');
    }
    expect(risLookupCitation.description).toContain('"ABl.Nr. 52/2006 …") returns found: false');
    expect(gazette?.resolvesVia).toContain('(zuletzt geändert durch)"), never searched');
  });

  it('never searches a later cite for a first cite with no number pair, Niederösterreich’s systematic "LGBl. 6075-1"', async () => {
    searchGazette.mockResolvedValue(zeroHits());
    const citation = 'LGBl. 6075-1 zuletzt geändert durch LGBl. Nr. 4/2020';
    const result = await lookup({ citation, state: 'niederoesterreich' });
    expect(searchGazette).not.toHaveBeenCalled();
    expect(result).toEqual({
      found: false,
      kind: 'gazette',
      guidance: `Could not read a gazette number from '${citation}'. A gazette citation needs a number and a year — 'BGBl. I Nr. 165/1999', 'BGBl. I 1999 Nr. 165', 'BGBl. Nr. 194/1961', 'RGBl. Nr. 189/1902', or 'LGBl. Nr. 61/2026' with a state hint. Formats: ris_list_reference topic citation_formats. To search without a number, browse with ris_search_gazette published_from/published_to.${ALSO('LGBl. Nr. 4/2020 (zuletzt geändert durch)')}`,
    });
  });

  it('keeps reading a law named by its amending act’s gazette number, whose words before it name no gazette', async () => {
    searchGazette.mockResolvedValue(zeroHits());
    await lookup({ citation: 'AngG idF des BG 3.7.1975 BGBl 1975/418 ArtII Abs1' });
    expect(searchGazette.mock.calls[0]?.[0]).toEqual({
      application: 'BgblPdf',
      number: '418/1975',
    });
  });

  it('keeps a gazette title the words run through ("LGBl. für Wien") one cite, its number searched', async () => {
    // "für" reads as a linking word, but "LGBl." before it carries no number of its own.
    searchGazette.mockResolvedValue(zeroHits());
    const result = await lookup({ citation: 'LGBl. für Wien Nr. 5/2020', state: 'wien' });
    expect(searchGazette.mock.calls.map(([sent]) => sent)).toEqual([
      { application: 'LgblAuth', number: '5/2020', state: 'wien' },
    ]);
    expect(result).toEqual({
      found: false,
      kind: 'gazette',
      guidance:
        'No gazette entry for 5/2020 in LgblAuth. Wien is carried in neither legacy series, so a pre-e-Recht Wiener number has no route here. Verify the number and year against the cite; browse the surrounding range with ris_search_gazette scope: wien, published_from/published_to.',
    });
  });
});

describe('risLookupCitation — a state gazette organ carrying its Bundesland (LGBlNÖ, LGBlBgld.) names the state', () => {
  /*
   * The suffixes RIS writes on a state gazette in a federal record's Stammnorm or Novellen organ,
   * each from a live BrKons record (2026-11-09): "BGBl. Nr. 32/1964 aufgehoben durch LGBlNÖ Nr.
   * 72/2016", "LGBlBgld. Nr. 3/1976 aufgehoben durch BGBl. I Nr. 141/2003", "LGBlW. Nr. 10/1970 …".
   */
  // [cite, the state it names, the legacy series probed after an LgblAuth miss]
  it.each([
    ['LGBlBgld. Nr. 3/1976', 'burgenland', true],
    ['LGBlKtn. Nr. 97/1995', 'kaernten', true],
    ['LGBlNÖ Nr. 72/2016', 'niederoesterreich', false],
    ['LGBlNÖ. Nr. 72/2016', 'niederoesterreich', false],
    ['LGBlOÖ. Nr. 68/1964', 'oberoesterreich', true],
    ['LGBlSbg. Nr. 3/2007', 'salzburg', true],
    ['LGBlStmk. Nr. 60/1972', 'steiermark', true],
    ['LGBlTir. Nr. 79/2004', 'tirol', true],
    ['LGBlVbg. Nr. 68/1923', 'vorarlberg', true],
    ['LGBlW. Nr. 10/1970', 'wien', false],
  ] as const)(
    '"%s" searches %s’s Landesgesetzblatt without a state hint',
    async (citation, state, legacy) => {
      searchGazette.mockResolvedValue(zeroHits());
      const result = await lookup({ citation });
      const number = /\d+\/\d+/.exec(citation)![0];
      expect(searchGazette.mock.calls.map(([params]) => params)).toEqual([
        { application: 'LgblAuth', number, state },
        ...(legacy ? [{ application: 'Lgbl', number, state }] : []),
      ]);
      expect(result).toMatchObject({ found: false, kind: 'gazette' });
      expect(result.guidance).not.toContain('without a state');
    },
  );

  it('resolves as the plain LGBl. cite with that state hint does, on both surfaces', async () => {
    searchGazette.mockResolvedValue(page('search-lgblauth.json'));
    const plain = await lookup({ citation: 'LGBl. Nr. 62/2026', state: 'salzburg' });
    searchGazette.mockClear();
    const result = await runToolContract(risLookupCitation, { citation: 'LGBlSbg. Nr. 62/2026' });
    expect(searchGazette.mock.calls[0]?.[0]).toEqual({
      application: 'LgblAuth',
      number: '62/2026',
      state: 'salzburg',
    });
    expect(result.structuredContent).toEqual(plain);
    expect(plain.resolution_note).toBe(
      'Resolved via ris_search_gazette (LgblAuth) — number "62/2026", scope: salzburg. 11838 more matched — list them with ris_search_gazette number: "62/2026", scope: salzburg.',
    );
    expect(readCommonMark(contentText(result))).toContain(
      `⟨strong⟩resolution_note⟨/strong⟩: ${plain.resolution_note}`,
    );
  });

  it('searches the state the organ names when the state hint names another', async () => {
    searchGazette.mockResolvedValue(zeroHits());
    const result = await lookup({ citation: 'LGBlBgld. Nr. 3/1976', state: 'tirol' });
    expect(searchGazette.mock.calls.map(([params]) => params)).toEqual([
      { application: 'LgblAuth', number: '3/1976', state: 'burgenland' },
      { application: 'Lgbl', number: '3/1976', state: 'burgenland' },
    ]);
    expect(result.guidance).toContain('scope: burgenland');
    // tirol is named only as the hint the organ overrode, never as a scope.
    expect(
      result.guidance?.replace(' The organ names Burgenland, so state tirol was not applied.', ''),
    ).not.toContain('tirol');
  });

  it('reads the first cite of a federal record’s promulgation string by its organ’s state', async () => {
    searchGazette.mockResolvedValue(zeroHits());
    const result = await lookup({
      citation: 'LGBlBgld. Nr. 3/1976 aufgehoben durch BGBl. I Nr. 141/2003',
    });
    expect(searchGazette.mock.calls.map(([params]) => params)).toEqual([
      { application: 'LgblAuth', number: '3/1976', state: 'burgenland' },
      { application: 'Lgbl', number: '3/1976', state: 'burgenland' },
    ]);
    expect(result.guidance).toMatch(
      /^No gazette entry for 3\/1976 in LgblAuth or the legacy Lgbl series/,
    );
    expect(result.guidance).toContain(
      ' The entry also cites BGBl. I Nr. 141/2003 (aufgehoben durch) — look it up as its own citation.',
    );
  });

  it.each([
    [
      'LGBlNÖ. Nr. 9020/9-0 aufgehoben durch BGBl. II Nr. 376/2021',
      'BGBl. II Nr. 376/2021 (aufgehoben durch)',
    ],
    [
      'LGBlNÖ. Nr. 9020-31 aufgehoben durch BGBl. I Nr. 78/2021',
      'BGBl. I Nr. 78/2021 (aufgehoben durch)',
    ],
  ])(
    'reads Niederösterreich’s systematic "%s" as no number, never searching the federal cite after it',
    async (citation, later) => {
      searchGazette.mockResolvedValue(zeroHits());
      const result = await lookup({ citation });
      expect(searchGazette).not.toHaveBeenCalled();
      expect(result.guidance).toMatch(/^Could not read a gazette number from /);
      expect(result.guidance).toContain(`The entry also cites ${later} — look it up`);
    },
  );

  it.each(['GVBlTirVbg.Nr. 47/1900', 'LGuVBlStmk. Nr. 1/1950', 'LGBlWien Nr. 1/2020'])(
    '"%s" names no gazette this lookup reads: unclassified, as before',
    async (citation) => {
      const result = await lookup({ citation });
      expect(result).toEqual({ found: false, kind: 'unknown', guidance: UNCLASSIFIED(citation) });
      expect(searchGazette).not.toHaveBeenCalled();
    },
  );

  // GBlÖ is read only as a whole word, so an organ's OÖ suffix is never the 1938–1945 gazette.
  it('never reads the OÖ suffix inside a state organ as the GBlÖ, even when it runs into the next word', async () => {
    searchGazette.mockResolvedValue(zeroHits());
    await lookup({ citation: 'LGBlOÖNr. 68/1964' });
    expect(searchGazette.mock.calls.map(([sent]) => sent.application)).not.toContain('BgblAlt');
  });

  it('advertises the state-marked organs on the state hint, citation_formats, and the legislation gazette fields', () => {
    const gazette = RIS_CITATION_FORMATS.find((format) => format.kind === 'gazette');
    const output = risSearchLegislation.output.shape.results.element.shape;
    for (const surface of [
      risLookupCitation.input.shape.state.description ?? '',
      gazette?.description ?? '',
      output.original_gazette.description ?? '',
      output.latest_change_gazette.description ?? '',
    ]) {
      expect(surface).toContain('LGBlNÖ');
    }
  });
});

describe('risLookupCitation — a state organ that overrides a disagreeing state hint says so', () => {
  const overridden = (organ: string, hint: string) =>
    ` The organ names ${organ}, so state ${hint} was not applied.`;

  /** The same citation's answer without a state hint, against the same page. */
  async function withoutHint(citation: string, answer: RisSearchResult) {
    searchGazette.mockReset();
    searchGazette.mockResolvedValue(answer);
    const result = await lookup({ citation });
    searchGazette.mockReset();
    return result;
  }

  it('names the hint after the filters in a resolution note, on both surfaces', async () => {
    const plain = await withoutHint('LGBlSbg. Nr. 62/2026', page('search-lgblauth.json'));
    searchGazette.mockResolvedValue(page('search-lgblauth.json'));
    const result = await runToolContract(risLookupCitation, {
      citation: 'LGBlSbg. Nr. 62/2026',
      state: 'tirol',
    });
    expect(searchGazette.mock.calls.map(([params]) => params)).toEqual([
      { application: 'LgblAuth', number: '62/2026', state: 'salzburg' },
    ]);
    const note = `Resolved via ris_search_gazette (LgblAuth) — number "62/2026", scope: salzburg.${overridden('Salzburg', 'tirol')} 11838 more matched — list them with ris_search_gazette number: "62/2026", scope: salzburg.`;
    expect(result.structuredContent).toEqual({ ...plain, resolution_note: note });
    expect(readCommonMark(contentText(result))).toContain(
      `⟨strong⟩resolution_note⟨/strong⟩: ${note}`,
    );
  });

  it('ends a miss’s guidance with it, on both surfaces', async () => {
    const plain = await withoutHint('LGBlBgld. Nr. 3/1976', zeroHits());
    searchGazette.mockResolvedValue(zeroHits());
    const result = await runToolContract(risLookupCitation, {
      citation: 'LGBlBgld. Nr. 3/1976',
      state: 'tirol',
    });
    const guidance = `${plain.guidance}${overridden('Burgenland', 'tirol')}`;
    expect(result.structuredContent).toEqual({ found: false, kind: 'gazette', guidance });
    expect(readCommonMark(contentText(result))).toBe(
      `⟨strong⟩found⟨/strong⟩: false\n⟨strong⟩kind⟨/strong⟩: gazette\n\n${guidance}`,
    );
  });

  it('names the organ’s Bundesland as RIS writes it and the hint as the code it folded to', async () => {
    const plain = await withoutHint('LGBlNÖ Nr. 72/2016', zeroHits());
    searchGazette.mockResolvedValue(zeroHits());
    const result = await lookup({ citation: 'LGBlNÖ Nr. 72/2016', state: 'Wien' });
    expect(result.guidance).toBe(`${plain.guidance}${overridden('Niederösterreich', 'wien')}`);
  });

  it('comes before the later cites of a several-cite string', async () => {
    const citation = 'LGBlBgld. Nr. 3/1976 aufgehoben durch BGBl. I Nr. 141/2003';
    const alone = await withoutHint('LGBlBgld. Nr. 3/1976', zeroHits());
    searchGazette.mockResolvedValue(zeroHits());
    const result = await lookup({ citation, state: 'tirol' });
    expect(result.guidance).toBe(
      `${alone.guidance}${overridden('Burgenland', 'tirol')} The entry also cites BGBl. I Nr. 141/2003 (aufgehoben durch) — look it up as its own citation.`,
    );
  });

  it('comes before the later cites in a several-cite string’s resolution note', async () => {
    searchGazette.mockResolvedValue(page('search-lgblauth.json'));
    const result = await lookup({
      citation: 'LGBlSbg. Nr. 62/2026 aufgehoben durch BGBl. I Nr. 141/2003',
      state: 'tirol',
    });
    expect(result.resolution_note).toBe(
      `Resolved via ris_search_gazette (LgblAuth) — number "62/2026", scope: salzburg.${overridden('Salzburg', 'tirol')} The entry also cites BGBl. I Nr. 141/2003 (aufgehoben durch) — look it up as its own citation. 11838 more matched — list them with ris_search_gazette number: "62/2026", scope: salzburg.`,
    );
  });

  it.each([
    ['an agreeing hint on a miss', 'LGBlBgld. Nr. 3/1976', 'burgenland', 'search-zero-hits.json'],
    [
      'an agreeing hint on a resolution',
      'LGBlSbg. Nr. 62/2026',
      'salzburg',
      'search-lgblauth.json',
    ],
  ])('adds nothing for %s', async (_case, citation, state, fixtureName) => {
    const plain = await withoutHint(citation, page(fixtureName));
    searchGazette.mockResolvedValue(page(fixtureName));
    expect(await lookup({ citation, state })).toEqual(plain);
  });

  it('adds nothing to a plain LGBl. cite, whose state the hint is', async () => {
    searchGazette.mockResolvedValue(page('search-lgblauth.json'));
    const result = await lookup({ citation: 'LGBl. Nr. 62/2026', state: 'tirol' });
    expect(searchGazette.mock.calls[0]?.[0]).toEqual({
      application: 'LgblAuth',
      number: '62/2026',
      state: 'tirol',
    });
    expect(result.resolution_note).not.toContain('was not applied');
  });
});

describe('risLookupCitation — splitting a gazette string stays linear in its length (#106)', () => {
  it.each([
    [
      'a cite and its linking words, repeated',
      (n: number) =>
        `BGBl. I Nr. 1/2000${' zuletzt geändert durch BGBl. I Nr. 2/2001'.repeat(Math.floor(n / 41))}`,
    ],
    [
      'a run of organ words before a later pair',
      (n: number) => `BGBl. I Nr. 1/2000 ${'BGBl. '.repeat(Math.floor(n / 6))}2/2001`,
    ],
    [
      'a run of linking words before a later pair',
      (n: number) => `BGBl. I Nr. 1/2000 ${'durch '.repeat(Math.floor(n / 6))}BGBl. 2/2001`,
    ],
    [
      'pairs with no words between',
      (n: number) => `BGBl. I Nr. 1/2000${' 2/2001'.repeat(Math.floor(n / 7))}`,
    ],
    [
      'one long line ending in a break before a later pair',
      (n: number) => `BGBl. I Nr. 1/2000 ${'§1 x'.repeat(Math.floor(n / 4))}\ny 2/2001`,
    ],
    [
      'breaks throughout before a later cite',
      (n: number) =>
        `BGBl. I Nr. 1/2000${'  \r\n'.repeat(Math.floor(n / 4))}zuletzt geändert durch BGBl. I Nr. 2/2001`,
    ],
    // The state-marked organ's suffix, past a whitespace run.
    [
      'a whitespace run after a state-marked organ',
      (n: number) => `LGBlNÖ${' '.repeat(n)}Nr. 1/2016`,
    ],
  ])('%s', { timeout: 0 }, async (_shape, build) => {
    searchGazette.mockResolvedValue(zeroHits());
    await expectLinearResolution(build, {}, 1_250);
  });

  it('repeated LGBl prefixes before a state-marked organ', { timeout: 0 }, async () => {
    searchGazette.mockResolvedValue(zeroHits());
    await expectLinearResolution(
      (n) => `${'LGBl '.repeat(Math.floor(n / 5))}LGBlNÖ Nr. 1/2016`,
      {},
      1_250,
    );
    // Every size is split and its organ's suffix read: each search names the state it carries.
    expect(new Set(searchGazette.mock.calls.map(([sent]) => JSON.stringify(sent)))).toEqual(
      new Set([
        JSON.stringify({ application: 'LgblAuth', number: '1/2016', state: 'niederoesterreich' }),
      ]),
    );
  });

  it('a later pair’s digit run, across the full 5k–320k span', { timeout: 0 }, async () => {
    searchGazette.mockResolvedValue(zeroHits());
    await expectLinearResolution(
      (n) => `BGBl. I Nr. 1/2000 zuletzt geändert durch BGBl. I Nr. ${'1'.repeat(n)}/2001`,
      {},
    );
  });
});

describe('risLookupCitation — case_number route', () => {
  it('matches a VfGH-shaped Geschäftszahl and resolves (record + resolution_note + alternatives_count + format() parity)', async () => {
    searchCaseLaw.mockResolvedValue(parseSearchResponse(fixture('search-vfgh.json')));
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const input = risLookupCitation.input.parse({ citation: 'V 23/2026' });
    const result = await risLookupCitation.handler(input, ctx);

    expect(searchCaseLaw).toHaveBeenCalledTimes(1);
    expect(searchCaseLaw.mock.calls[0]?.[0]).toEqual({
      caseNumber: 'V 23/2026',
      court: 'vfgh',
      pageSize: 100,
    });

    const hit = parseSearchResponse(fixture('search-vfgh.json')).hits[0]!;
    const expectedRecord = toCaseLawRecord(hit, 'Vfgh');
    expect(result.found).toBe(true);
    expect(result.kind).toBe('case_number');
    expect(result.record).toEqual(expectedRecord);
    expect(result.alternatives_count).toBe(24056); // total 24057 - the one returned hit
    expect(result.resolution_note).toBe(
      'Resolved via ris_search_case_law (Vfgh) — Geschäftszahl "V 23/2026". 24056 more matched — list them with ris_search_case_law court: vfgh, case_number: "V 23/2026".',
    );

    const text = (risLookupCitation.format!(result)[0] as { type: 'text'; text: string }).text;
    expectRecordRendered(text, expectedRecord);
  });

  it('asks RIS for headnotes and decision texts alike on the case-number and collection routes (#62)', async () => {
    // Neither route names a decision type, and RIS serves only Rechtssätze on vfgh, vwgh,
    // and justiz without a Dokumenttyp flag — so the unset type has to reach the wire as both.
    const actual = await vi.importActual<typeof import('@/services/ris/ris-service.js')>(
      '@/services/ris/ris-service.js',
    );
    const realService = new actual.RisService('ris-austria-mcp-server/test');
    const fetchMock = vi.fn((_url: unknown) =>
      Promise.resolve(new Response(JSON.stringify(fixture('search-justiz-gz-joined.json')))),
    );
    vi.stubGlobal('fetch', fetchMock);
    searchCaseLaw.mockImplementation((params, ctx) => realService.searchCaseLaw(params, ctx));

    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const byCase = await risLookupCitation.handler(
      risLookupCitation.input.parse({ citation: '6Ob236/23h' }),
      ctx,
    );
    await risLookupCitation.handler(
      risLookupCitation.input.parse({ citation: 'VfSlg 19.632/2012' }),
      ctx,
    );
    vi.unstubAllGlobals();

    const urls = fetchMock.mock.calls.map(([url]) => new URL(String(url)));
    expect(urls.map((url) => url.searchParams.get('Applikation'))).toEqual(['Justiz', 'Vfgh']);
    for (const url of urls) {
      expect(url.searchParams.get('Dokumenttyp.SucheInRechtssaetzen')).toBe('true');
      expect(url.searchParams.get('Dokumenttyp.SucheInEntscheidungstexten')).toBe('true');
    }
    // Both routes rank a 100-hit page (#48): "VwSlg 19508 *" matches 29 documents, past RIS's default 20.
    expect(urls.map((url) => url.searchParams.get('DokumenteProSeite'))).toEqual([
      'OneHundred',
      'OneHundred',
    ]);
    // This Rechtssätze-only page leads with a 1952 headnote listing 6Ob236/23h among its
    // split case numbers (#53); the pick is a headnote the cited decision leads (#48).
    expect(byCase.found).toBe(true);
    expect(byCase.record).toMatchObject({
      document_number: 'JJR_20240221_OGH0002_0060OB00236_23H0000_002',
    });
    expect((byCase.record as { case_numbers: string[] }).case_numbers).toEqual(['6Ob236/23h']);
  });

  it('matches a VwGH-shaped Geschäftszahl ("Ra …") and routes to court vwgh', async () => {
    searchCaseLaw.mockResolvedValue(zeroHits());
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const input = risLookupCitation.input.parse({ citation: 'Ro 2026/03/0016' });
    const result = await risLookupCitation.handler(input, ctx);

    expect(searchCaseLaw.mock.calls[0]?.[0]).toEqual({
      caseNumber: 'Ro 2026/03/0016',
      court: 'vwgh',
      pageSize: 100,
    });
    expect(result).toEqual({
      found: false,
      kind: 'case_number',
      guidance:
        "No decision for 'Ro 2026/03/0016' in Vwgh. Pass court explicitly if known — Geschäftszahl format examples per court: ris_list_reference topic courts. Note Justiz carries selected decisions only. Keyword fallback: ris_search_case_law with query.",
    });
  });

  it('resolves a bare VwGH Geschäftszahl to its decision text, its Rechtssätze counted as alternatives', async () => {
    const result = await resolveAgainst(searchCaseLaw, 'search-vwgh-ra-2023-21-0160-both.json', {
      citation: 'Ra 2023/21/0160',
    });
    expect(searchCaseLaw.mock.calls).toEqual([
      [
        { caseNumber: 'Ra 2023/21/0160', court: 'vwgh', pageSize: 100 },
        expect.anything(),
        expect.anything(),
      ],
    ]);
    expect(documentNumberOf(result)).toBe('JWT_2023210160_20251218L00');
    expect(result.alternatives_count).toBe(6);
    expect(result.resolution_note).toBe(
      'Resolved via ris_search_case_law (Vwgh) — Geschäftszahl "Ra 2023/21/0160". 6 more matched — list them with ris_search_case_law court: vwgh, case_number: "Ra 2023/21/0160".',
    );
  });

  it('matches a Justiz-shaped Geschäftszahl ("14Os49/26a") and routes to court justiz', async () => {
    searchCaseLaw.mockResolvedValue(zeroHits());
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const input = risLookupCitation.input.parse({ citation: '14Os49/26a' });
    const result = await risLookupCitation.handler(input, ctx);

    expect(searchCaseLaw.mock.calls[0]?.[0]).toEqual({
      caseNumber: '14Os49/26a',
      court: 'justiz',
      pageSize: 100,
    });
    expect(result).toEqual({
      found: false,
      kind: 'case_number',
      guidance:
        "No decision for '14Os49/26a' in Justiz. Pass court explicitly if known — Geschäftszahl format examples per court: ris_list_reference topic courts. Note Justiz carries selected decisions only. Keyword fallback: ris_search_case_law with query.",
    });
  });

  it('probes dsk then dok in order for the shared DSB/Dok Geschäftszahl shape, resolving on the second candidate', async () => {
    // The second resolved value is reused generically for its non-empty shape only — the
    // fixture's own embedded court identity is irrelevant to what this test verifies (the
    // probe order and which candidate the resolution settles on).
    searchCaseLaw
      .mockResolvedValueOnce(zeroHits())
      .mockResolvedValueOnce(pageCarrying('search-vfgh.json', '2025-0.934.677'));
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const input = risLookupCitation.input.parse({ citation: '2025-0.934.677' });
    const result = await risLookupCitation.handler(input, ctx);

    expect(searchCaseLaw).toHaveBeenCalledTimes(2);
    expect(searchCaseLaw.mock.calls[0]?.[0]).toEqual({
      caseNumber: '2025-0.934.677',
      court: 'dsk',
      pageSize: 100,
    });
    expect(searchCaseLaw.mock.calls[1]?.[0]).toEqual({
      caseNumber: '2025-0.934.677',
      court: 'dok',
      pageSize: 100,
    });
    expect(result.found).toBe(true);
    expect(result.kind).toBe('case_number');
    expect(result.resolution_note).toContain('Resolved via ris_search_case_law (Dok)');
    expect(result.resolution_note).toContain('list them with ris_search_case_law court: dok');
  });

  it('honors an explicit court hint, bypassing format-based court detection entirely', async () => {
    searchCaseLaw.mockResolvedValue(zeroHits());
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    // "2025-0.934.677" auto-detects to ['dsk', 'dok'] by shape alone — the court hint overrides
    // both candidates and probes only the named court.
    const input = risLookupCitation.input.parse({ citation: '2025-0.934.677', court: 'justiz' });
    await risLookupCitation.handler(input, ctx);

    expect(searchCaseLaw).toHaveBeenCalledTimes(1);
    expect(searchCaseLaw.mock.calls[0]?.[0]).toEqual({
      caseNumber: '2025-0.934.677',
      court: 'justiz',
      pageSize: 100,
    });
  });

  /*
   * Under kind auto the terminal ";" a norms_cited entry ends in is dropped before classifying,
   * so it reaches the case-number and ECLI routes too: each cite runs its plain form's search
   * and comes back with its plain form's whole result. A forced kind keeps it (#73 suite).
   */
  it.each([
    ['Ro 2026/03/0016;', 'Ro 2026/03/0016', 'search-zero-hits.json'],
    ['V 23/2026;', 'V 23/2026', 'search-vfgh.json'],
    ['ECLI:AT:VFGH:2026:G13.2025;', 'ECLI:AT:VFGH:2026:G13.2025', 'search-ecli-vfgh-g13-2025.json'],
  ])('"%s" runs the search "%s" runs and returns its result', async (citation, plain, name) => {
    searchCaseLaw.mockResolvedValue(page(name));
    const result = await lookup({ citation });
    const reference = await lookup({ citation: plain });
    expect(searchCaseLaw).toHaveBeenCalledTimes(2);
    expect(searchCaseLaw.mock.calls[0]?.[0]).toEqual(searchCaseLaw.mock.calls[1]?.[0]);
    expect(result).toEqual(reference);
    expect(result.kind).toBe('case_number');
  });

  it('a ";"-terminated Geschäftszahl names the plain number on both surfaces', async () => {
    searchCaseLaw.mockResolvedValue(zeroHits());
    const result = await runToolContract(risLookupCitation, { citation: 'Ro 2026/03/0016;' });
    const guidance =
      "No decision for 'Ro 2026/03/0016' in Vwgh. Pass court explicitly if known — Geschäftszahl format examples per court: ris_list_reference topic courts. Note Justiz carries selected decisions only. Keyword fallback: ris_search_case_law with query.";
    expect(searchCaseLaw.mock.calls[0]?.[0]).toEqual({
      caseNumber: 'Ro 2026/03/0016',
      court: 'vwgh',
      pageSize: 100,
    });
    expect(result.structuredContent).toEqual({ found: false, kind: 'case_number', guidance });
    expect(contentText(result)).toBe(`**found**: false\n**kind**: case_number\n\n${guidance}`);
  });

  it('says no court was searched when a forced case_number kind has no recognizable shape and no court hint', async () => {
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const input = risLookupCitation.input.parse({
      citation: 'not a case number',
      kind: 'case_number',
    });
    const result = await risLookupCitation.handler(input, ctx);

    expect(result).toEqual({
      found: false,
      kind: 'case_number',
      guidance:
        "Could not tell which court 'not a case number' belongs to from its format, so no court was searched. Pass court — Geschäftszahl format examples per court: ris_list_reference topic courts. Keyword fallback: ris_search_case_law with query.",
    });
    expect(searchCaseLaw).not.toHaveBeenCalled();
    const text = (risLookupCitation.format!(result)[0] as { type: 'text'; text: string }).text;
    expect(text).toContain(result.guidance);
  });
});

describe('risLookupCitation — collection_number route', () => {
  it('parses a VfSlg citation (dot-thousands kept) and resolves (record + resolution_note + alternatives_count + format() parity)', async () => {
    searchCaseLaw.mockResolvedValue(parseSearchResponse(fixture('search-vfgh.json')));
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const input = risLookupCitation.input.parse({ citation: 'VfSlg 19.632/2012' });
    const result = await risLookupCitation.handler(input, ctx);

    expect(searchCaseLaw.mock.calls[0]?.[0]).toEqual({
      collectionNumber: '19.632',
      court: 'vfgh',
      pageSize: 100,
    });

    const hit = parseSearchResponse(fixture('search-vfgh.json')).hits[0]!;
    const expectedRecord = toCaseLawRecord(hit, 'Vfgh');
    expect(result.found).toBe(true);
    expect(result.kind).toBe('collection_number');
    expect(result.record).toEqual(expectedRecord);
    expect(result.alternatives_count).toBe(24056); // total 24057 - the one returned hit
    expect(result.resolution_note).toBe(
      'Resolved via ris_search_case_law (Vfgh) — Sammlungsnummer "19.632". 24056 more matched — list them with ris_search_case_law court: vfgh, collection_number: "19.632".',
    );

    const text = (risLookupCitation.format!(result)[0] as { type: 'text'; text: string }).text;
    expectRecordRendered(text, expectedRecord);
  });

  it('returns the parse-failure message when a forced collection_number kind does not match the VfSlg/VwSlg shape', async () => {
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const input = risLookupCitation.input.parse({
      citation: 'VfSlgXXX',
      kind: 'collection_number',
    });
    const result = await risLookupCitation.handler(input, ctx);

    expect(result).toEqual({
      found: false,
      kind: 'collection_number',
      guidance:
        "Could not read a collection number from 'VfSlgXXX'. Expected 'VfSlg 19.632/2012' or 'VwSlg 18.000 A/2010'. Fallback: ris_search_case_law court: vfgh | vwgh with query.",
    });
    expect(searchCaseLaw).not.toHaveBeenCalled();
  });

  it('names both filters when a VwSlg cite with a year matches nothing in either search (#99)', async () => {
    searchCaseLaw.mockResolvedValue(zeroHits());
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const input = risLookupCitation.input.parse({ citation: 'VwSlg 18.000 A/2010' });
    const result = await risLookupCitation.handler(input, ctx);

    expect(searchCaseLaw.mock.calls.map(([params]) => params)).toEqual([
      { collectionNumber: 'VwSlg 18000 A*', court: 'vwgh', pageSize: 100 },
      {
        collectionNumber: '*18000*',
        court: 'vwgh',
        decidedFrom: '2010-01-01',
        decidedTo: '2010-12-31',
        pageSize: 100,
      },
    ]);
    expect(result).toEqual({
      found: false,
      kind: 'collection_number',
      guidance:
        'No decision for VwSlg 18.000 A/2010 — Sammlungsnummer "VwSlg 18000 A*" matched nothing, and "*18000*" decided 2010-01-01 to 2010-12-31, which finds the number in any shape VwGH stores it, matched no row naming that cite. Verify the number, the part letter (A administrative, F finance), and the year against the cite. Keyword fallback: ris_search_case_law court: vwgh with query.',
    });
  });
});

describe('risLookupCitation — VwGH collection numbers use the labelled cite (#25)', () => {
  /*
   * RIS stores Sammlungsnummer differently per court (live-confirmed against
   * data.bka.gv.at/ris/api/v2.6/judikatur): Vfgh holds the bare number, Vwgh the full
   * labelled undotted cite. Every row is [citation, expected Sammlungsnummer filter].
   */
  const FILTERS: ReadonlyArray<[string, string]> = [
    // The thousands dot must go — "VwSlg 18.000 A/2010" returns 0 upstream, undotted returns 3.
    ['VwSlg 18.000 A/2010', 'VwSlg 18000 A*'],
    ['VwSlg 18000 A/2010', 'VwSlg 18000 A*'],
    // A cite without the part letter or year still resolves through the space-anchored prefix.
    ['VwSlg 18014', 'VwSlg 18014 *'],
    ['VwSlg 18.014', 'VwSlg 18014 *'],
    // The A and F series reuse numbers, so a cited part letter is kept and wildcarded in place.
    ['VwSlg 8000 F/2005', 'VwSlg 8000 F*'],
    ['VwSlg 1800 f/1958', 'VwSlg 1800 F*'],
    // VfGH is unaffected — it stores the bare number and matches it dotted or undotted.
    ['VfSlg 19.632/2012', '19.632'],
    ['VfSlg 19632/2012', '19632'],
  ];

  it.each(FILTERS)(
    'sends "%s" to searchCaseLaw as Sammlungsnummer "%s"',
    async (citation, collectionNumber) => {
      searchCaseLaw.mockResolvedValue(zeroHits());
      const ctx = createMockContext({ errors: risLookupCitation.errors });
      await risLookupCitation.handler(risLookupCitation.input.parse({ citation }), ctx);
      expect(searchCaseLaw.mock.calls[0]?.[0]).toMatchObject({ collectionNumber });
    },
  );

  it('names the filter it sent in resolution_note, so the resolution is reproducible in ris_search_case_law', async () => {
    searchCaseLaw.mockResolvedValue(parseSearchResponse(fixture('search-vfgh.json')));
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const result = await risLookupCitation.handler(
      risLookupCitation.input.parse({ citation: 'VwSlg 18.000 A/2010' }),
      ctx,
    );

    expect(result.found).toBe(true);
    expect(result.resolution_note).toContain('Sammlungsnummer "VwSlg 18000 A*"');
    // The as-cited dotted number is display-only and must never reach the filter.
    expect(result.resolution_note).not.toContain('"18.000"');
  });

  it('tells a VwGH miss which two filters it searched, rather than sending it back through the same query (#99)', async () => {
    searchCaseLaw.mockResolvedValue(zeroHits());
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const vwgh = await risLookupCitation.handler(
      risLookupCitation.input.parse({ citation: 'VwSlg 18.000 A/2010' }),
      ctx,
    );
    searchCaseLaw.mockClear();
    const vfgh = await risLookupCitation.handler(
      risLookupCitation.input.parse({ citation: 'VfSlg 19.632/2012' }),
      ctx,
    );

    // Stored shapes the labelled prefix never reaches make "already the form VwGH stores" false.
    expect(vwgh.guidance).not.toContain('already carries');
    expect(vwgh.guidance).toContain('"VwSlg 18000 A*" matched nothing');
    expect(vwgh.guidance).toContain('"*18000*" decided 2010-01-01 to 2010-12-31');
    expect(vwgh.guidance).toContain('part letter');
    // The retry it must NOT offer: the same collection_number the tool just sent upstream.
    expect(vwgh.guidance).not.toContain('collection_number');
    // The VfGH branch keeps the shorter recipe — its bare number already is the accepted form.
    expect(vfgh.guidance).toContain('bare number VfGH stores');
    expect(vfgh.guidance).not.toContain('labelled undotted');
  });
});

describe('risLookupCitation — a VwSlg number without its part letter names two decisions', () => {
  /*
   * The A and F series reuse numbers, so the space-anchored wildcard a part-letter-less cite
   * produces ("VwSlg 8000 *") spans both. The fixture is that live response verbatim: five
   * Rechtssätze across VwSlg 8000 F/2005 and VwSlg 8000 A/1971. Resolving to hits[0] would
   * hand back the 2005 finance decision for a cite that names the 1971 one just as well.
   */
  const spanned = () => parseSearchResponse(fixture('search-vwgh-collection-span.json'));

  it('reports the distinct cites it matched instead of resolving to the first hit', async () => {
    searchCaseLaw.mockResolvedValue(spanned());
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const result = await risLookupCitation.handler(
      risLookupCitation.input.parse({ citation: 'VwSlg 8000' }),
      ctx,
    );

    expect(searchCaseLaw.mock.calls[0]?.[0]).toMatchObject({ collectionNumber: 'VwSlg 8000 *' });
    expect(result.found).toBe(false);
    expect(result.record).toBeUndefined();
    expect(result.alternatives_count).toBeUndefined();
    expect(result.guidance).toContain('names more than one decision');
    expect(result.guidance).toContain('VwSlg 8000 F/2005');
    expect(result.guidance).toContain('VwSlg 8000 A/1971');
    expect(result.guidance).toContain('ris_search_case_law court: vwgh');
  });

  it('resolves normally when the cite carries the part letter that separates the two series', async () => {
    searchCaseLaw.mockResolvedValue(spanned());
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const result = await risLookupCitation.handler(
      risLookupCitation.input.parse({ citation: 'VwSlg 8000 A/1971' }),
      ctx,
    );

    expect(searchCaseLaw.mock.calls[0]?.[0]).toMatchObject({ collectionNumber: 'VwSlg 8000 A*' });
    expect(result.found).toBe(true);
    expect(result.resolution_note).toContain('Sammlungsnummer "VwSlg 8000 A*"');
  });

  it('leaves a single-decision match resolved — the check fires on distinct cites, not on hit count', async () => {
    const singleDecision = spanned();
    searchCaseLaw.mockResolvedValue({
      ...singleDecision,
      hits: singleDecision.hits.filter((hit) =>
        hit.metadata.controller === 'Judikatur'
          ? hit.metadata.collectionNumber === 'VwSlg 8000 A/1971'
          : false,
      ),
    });
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const result = await risLookupCitation.handler(
      risLookupCitation.input.parse({ citation: 'VwSlg 8000' }),
      ctx,
    );

    expect(result.found).toBe(true);
    expect(result.alternatives_count).toBe(4);
  });
});

describe('risLookupCitation — a collection cite’s year picks the decision it names (#90, #100)', () => {
  /*
   * Every fixture is the live page the collection route's one request returns (captured
   * 2026-10-30). A hit agrees with a cited year when that is its decision year or, on VwGH, the
   * year its stored Sammlungsnummer carries — RIS labels some old decisions with their
   * Geschäftszahl year ("VwSlg 6843 A/1964", decided 1966-01-20) or a typo ("VwSlg 2524
   * A/19852", decided 1952). VfSlg numbering restarted in 1921, so VfSlg 8, 11, 35, and 60
   * each name a 1919–1920 decision and a 1921 one.
   */
  const VFSLG_8 = 'search-vfgh-vfslg-8-both.json';
  const VFSLG_17898 = 'search-vfgh-vfslg-17898-both.json';
  const VFSLG_19632 = 'search-vfgh-vfslg-19632-both.json';
  const VWSLG_8000 = 'search-vwgh-collection-span.json';
  const VWSLG_18000_A = 'search-vwgh-vwslg-18000-a.json';

  it.each([
    ['VfSlg 8/1919', VFSLG_8, 'JFT_19190506_19Z00125_00', 'Z125/19'],
    // A two-digit year compares on its last two digits.
    ['VfSlg 8/19', VFSLG_8, 'JFT_19190506_19Z00125_00', 'Z125/19'],
    ['VwSlg 8000/1971', VWSLG_8000, 'JWR_1970000289_19710326X01', '0289/70'],
  ])(
    '%s resolves to the decision of the year cited in %s — %s (%s)',
    async (citation, name, documentNumber, caseNumber) => {
      const result = await resolveAgainst(searchCaseLaw, name, { citation });
      expect(result.found).toBe(true);
      expect(documentNumberOf(result)).toBe(documentNumber);
      expect((result.record as { case_numbers: string[] }).case_numbers).toEqual([caseNumber]);
    },
  );

  it.each([
    // The regression gate: every cite that resolves correctly today keeps resolving to the same document.
    ['VfSlg 19.632/2012', VFSLG_19632, 'JFT_09879686_11U00466_2_00'],
    ['VfSlg 19.632', VFSLG_19632, 'JFT_09879686_11U00466_2_00'],
    ['VfSlg 19.632/12', VFSLG_19632, 'JFT_09879686_11U00466_2_00'],
    ['VwSlg 18.000 A/2010', VWSLG_18000_A, 'JWT_2010020196_20101126X00'],
    ['VwSlg 18.000 A', VWSLG_18000_A, 'JWT_2010020196_20101126X00'],
    ['VwSlg 18000 A/10', VWSLG_18000_A, 'JWT_2010020196_20101126X00'],
    // Mislabelled rows resolve under the decision year and under RIS's own label alike.
    ['VwSlg 6843 A/1966', 'search-vwgh-vwslg-6843-a.json', 'JWR_1964002194_19660120X01'],
    ['VwSlg 6843 A/1964', 'search-vwgh-vwslg-6843-a.json', 'JWR_1964002194_19660120X01'],
    ['VwSlg 2524 A/1952', 'search-vwgh-vwslg-2524-a.json', 'JWR_1951002862_19520505X01'],
    ['VwSlg 2524 A/19852', 'search-vwgh-vwslg-2524-a.json', 'JWR_1951002862_19520505X01'],
    ['VfSlg 8/1921', VFSLG_8, 'JFT_19210426_21E00001_00'],
    ['VfSlg 17.898/2006', VFSLG_17898, 'JFT_09939075_06A00011_00'],
  ])('%s keeps resolving against %s to %s', async (citation, name, documentNumber) => {
    const result = await resolveAgainst(searchCaseLaw, name, { citation });
    expect(result.found).toBe(true);
    expect(documentNumberOf(result)).toBe(documentNumber);
  });

  it('keeps counting the filter’s matches in alternatives_count and the recipe once the year narrowed the pick', async () => {
    const result = await resolveAgainst(searchCaseLaw, VFSLG_8, { citation: 'VfSlg 8/1919' });
    expect(documentNumberOf(result)).toBe('JFT_19190506_19Z00125_00');
    expect(result.alternatives_count).toBe(3);
    expect(result.resolution_note).toBe(
      'Resolved via ris_search_case_law (Vfgh) — Sammlungsnummer "8". 3 more matched — list them with ris_search_case_law court: vfgh, collection_number: "8".',
    );
  });

  /*
   * A VwSlg row also sends the #99 fallback search ("*<n>*" in the cited year), whose live page
   * is the fourth column — empty for both — so its year-mismatch guidance comes after two
   * requests. A VfSlg cite sends one.
   */
  it.each([
    [
      'VfSlg 19.632/2020',
      VFSLG_19632,
      'No decision for VfSlg 19.632/2020 — Sammlungsnummer "19.632" matched VfSlg 19.632/2012, decided in another year (VfSlg volumes run by decision year). Verify the year against the cite; if VfSlg 19.632/2012 is the decision meant, retry with that cite. All matches: ris_search_case_law court: vfgh, collection_number: "19.632".',
      undefined,
    ],
    [
      'VwSlg 18.000 A/2020',
      VWSLG_18000_A,
      'No decision for VwSlg 18.000 A/2020 — Sammlungsnummer "VwSlg 18000 A*" matched VwSlg 18000 A/2010, dated another year by both its decision date and its Sammlungsnummer. Verify the year against the cite; if VwSlg 18000 A/2010 is the decision meant, retry with that cite. All matches: ris_search_case_law court: vwgh, collection_number: "VwSlg 18000 A*".',
      'search-vwgh-vwslg-fallback-18000-2020.json',
    ],
    [
      'VwSlg 8000/1980',
      VWSLG_8000,
      'No decision for VwSlg 8000/1980 — Sammlungsnummer "VwSlg 8000 *" matched VwSlg 8000 F/2005 and VwSlg 8000 A/1971, each dated another year by both its decision date and its Sammlungsnummer. Verify the year against the cite; retry with the cite of the decision meant. All matches: ris_search_case_law court: vwgh, collection_number: "VwSlg 8000 *".',
      'search-vwgh-vwslg-fallback-8000-1980.json',
    ],
    [
      // The "17330 - 17898" Rechtssatz is dated 2004-10-13, 17.330's decision — it confirms only that number.
      'VfSlg 17.898/2004',
      VFSLG_17898,
      'No decision for VfSlg 17.898/2004 — Sammlungsnummer "17.898" matched VfSlg 17.898/2006, decided in another year (VfSlg volumes run by decision year). Verify the year against the cite; if VfSlg 17.898/2006 is the decision meant, retry with that cite. All matches: ris_search_case_law court: vfgh, collection_number: "17.898".',
      undefined,
    ],
    [
      'VfSlg 8/1925',
      VFSLG_8,
      'No decision for VfSlg 8/1925 — Sammlungsnummer "8" matched VfSlg 8/1921 and VfSlg 8/1919, each decided in another year (VfSlg volumes run by decision year). Verify the year against the cite; retry with the cite of the decision meant. All matches: ris_search_case_law court: vfgh, collection_number: "8".',
      undefined,
    ],
  ])(
    '%s matched only other years — found: false naming each cite the number does match',
    async (citation, name, guidance, fallback) => {
      searchCaseLaw.mockResolvedValueOnce(page(name));
      if (fallback !== undefined) searchCaseLaw.mockResolvedValueOnce(page(fallback));
      const result = await lookup({ citation });
      expect(searchCaseLaw).toHaveBeenCalledTimes(fallback === undefined ? 1 : 2);
      expect(result).toEqual({ found: false, kind: 'collection_number', guidance });
    },
  );

  it('leaves the year unchecked when no hit is dated to the cited decision', async () => {
    // Only the "17330 - 17898" Rechtssatz: it is dated by 17.330's decision, so it says nothing about 17.898's year.
    const base = page(VFSLG_17898);
    const multiNumber = base.hits.filter(
      (hit) =>
        hit.metadata.controller === 'Judikatur' &&
        hit.metadata.collectionNumber === '17330 - 17898',
    );
    expect(multiNumber).toHaveLength(1);
    for (const citation of ['VfSlg 17.898/2004', 'VfSlg 17.898/2006', 'VfSlg 17.898/1990']) {
      searchCaseLaw.mockResolvedValue({ ...base, hits: multiNumber });
      const result = await risLookupCitation.handler(
        risLookupCitation.input.parse({ citation }),
        createMockContext({ errors: risLookupCitation.errors }),
      );
      expect(result.found, citation).toBe(true);
      expect(documentNumberOf(result), citation).toBe('JFR_09958987_04A00005_01');
    }
  });

  it.each([
    ['8', VFSLG_8, '1921', '1919'],
    ['11', 'search-vfgh-vfslg-11-both.json', '1921', '1919'],
    ['35', 'search-vfgh-vfslg-35-both.json', '1921', '1919'],
    ['60', 'search-vfgh-vfslg-60-both.json', '1921', '1920'],
  ])(
    'VfSlg %s without its year names two decisions — found: false naming both dated cites',
    async (number, name, later, earlier) => {
      const result = await resolveAgainst(searchCaseLaw, name, { citation: `VfSlg ${number}` });
      expect(searchCaseLaw).toHaveBeenCalledTimes(1);
      expect(result).toEqual({
        found: false,
        kind: 'collection_number',
        guidance: `VfSlg ${number} names more than one decision — Sammlungsnummer "${number}" matched VfSlg ${number}/${later} and VfSlg ${number}/${earlier}. VfSlg numbering restarted in 1921, so a number from the 1919–1920 volumes names a later decision too, and the year is what picks one — retry with the full cite. All matches: ris_search_case_law court: vfgh, collection_number: "${number}".`,
      });
    },
  );

  /*
   * One request where the first search decides: a hit of the cited year, every VfSlg cite, and
   * every yearless VwSlg cite. A VwSlg cite with a year that the first search misses sends the #99
   * fallback as its second, its page the live one for that number and year.
   */
  it('sends one RIS request where the first search decides and two where a VwSlg cite with a year misses it, through the real service', async () => {
    const actual = await vi.importActual<typeof import('@/services/ris/ris-service.js')>(
      '@/services/ris/ris-service.js',
    );
    const realService = new actual.RisService('ris-austria-mcp-server/test');
    searchCaseLaw.mockImplementation((...args: Parameters<typeof realService.searchCaseLaw>) =>
      realService.searchCaseLaw(...args),
    );
    const fallback = (key: string) => `search-vwgh-vwslg-fallback-${key}.json`;
    const CASES: ReadonlyArray<[string, readonly string[]]> = [
      ['VfSlg 19.632/2020', [VFSLG_19632]],
      ['VfSlg 19.632/2012', [VFSLG_19632]],
      ['VfSlg 19.632', [VFSLG_19632]],
      ['VwSlg 18.000 A/2020', [VWSLG_18000_A, fallback('18000-2020')]],
      ['VwSlg 18.000 A/2010', [VWSLG_18000_A]],
      ['VwSlg 18.000 A', [VWSLG_18000_A]],
      ['VwSlg 18000 A/10', [VWSLG_18000_A]],
      ['VfSlg 8/1919', [VFSLG_8]],
      ['VfSlg 8/1921', [VFSLG_8]],
      ['VfSlg 8', [VFSLG_8]],
      ['VfSlg 11', ['search-vfgh-vfslg-11-both.json']],
      ['VfSlg 35', ['search-vfgh-vfslg-35-both.json']],
      ['VfSlg 60', ['search-vfgh-vfslg-60-both.json']],
      ['VwSlg 8000/1971', [VWSLG_8000]],
      ['VwSlg 8000/1980', [VWSLG_8000, fallback('8000-1980')]],
      ['VwSlg 8000', [VWSLG_8000]],
      ['VwSlg 1809/50', ['search-vwgh-vwslg-1809.json', fallback('1809-1950')]],
      ['VfSlg 17.898/2006', [VFSLG_17898]],
      ['VfSlg 17.898/2004', [VFSLG_17898]],
      ['VwSlg 6843 A/1966', ['search-vwgh-vwslg-6843-a.json']],
      ['VwSlg 6843 A/1964', ['search-vwgh-vwslg-6843-a.json']],
      ['VwSlg 2524 A/1952', ['search-vwgh-vwslg-2524-a.json']],
      ['VwSlg 1485 A', ['search-zero-hits.json']],
      ['VfSlg 99999/2010', ['search-zero-hits.json']],
    ];
    try {
      for (const [citation, answers] of CASES) {
        let served = 0;
        const fetchMock = vi.fn((_url: unknown) => {
          const answer = answers[served] ?? 'search-zero-hits.json';
          served += 1;
          return Promise.resolve(new Response(JSON.stringify(fixture(answer))));
        });
        vi.stubGlobal('fetch', fetchMock);
        await risLookupCitation.handler(
          risLookupCitation.input.parse({ citation }),
          createMockContext({ errors: risLookupCitation.errors }),
        );
        expect(fetchMock, citation).toHaveBeenCalledTimes(answers.length);
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    ['VfSlg 19.632/2020', VFSLG_19632],
    ['VwSlg 18.000 A/2020', VWSLG_18000_A],
    ['VfSlg 8', VFSLG_8],
  ])(
    'renders the %s guidance in content[] as structuredContent carries it',
    async (citation, name) => {
      searchCaseLaw.mockResolvedValue(page(name));
      const result = await runToolContract(risLookupCitation, { citation });
      const { found, guidance } = result.structuredContent as { found: boolean; guidance: string };
      expect(found).toBe(false);
      expect(guidance).toContain(citation);
      expect(readCommonMark(contentText(result))).toBe(
        `⟨strong⟩found⟨/strong⟩: false\n⟨strong⟩kind⟨/strong⟩: collection_number\n\n${guidance}`,
      );
    },
  );

  it('renders a stored Sammlungsnummer carrying Markdown verbatim in the year-mismatch guidance', async () => {
    const base = page('search-vwgh-vwslg-1809.json');
    const stored = `VwSlg 1809 F/1958 ${HOSTILE_TEXT.inline} | \\\n${HOSTILE_TEXT.listOpener}`;
    searchCaseLaw.mockResolvedValue({
      ...base,
      hits: base.hits.map((hit) => ({
        ...hit,
        metadata: { ...hit.metadata, collectionNumber: stored } as RisHit['metadata'],
      })),
    });
    const result = await runToolContract(risLookupCitation, { citation: 'VwSlg 1809/50' });
    const { guidance } = result.structuredContent as { guidance: string };
    expect(guidance).toContain(`matched ${stored}, dated another year`);
    expect(readCommonMark(contentText(result))).toBe(
      `⟨strong⟩found⟨/strong⟩: false\n⟨strong⟩kind⟨/strong⟩: collection_number\n\n${guidance}`,
    );
  });

  it('states the year check and the yearless VfSlg ambiguity in the description and citation_formats', () => {
    const collection = RIS_CITATION_FORMATS.find((format) => format.kind === 'collection_number');
    for (const surface of [risLookupCitation.description, collection?.resolvesVia ?? '']) {
      expect(surface).toContain('the year its Sammlungsnummer carries');
      expect(surface).toContain('two-digit year');
      expect(surface).toContain('VfSlg numbering restarted in 1921');
    }
  });
});

describe('risLookupCitation — a VwSlg cite stored in another shape resolves through one more search (#99)', () => {
  /*
   * VwGH stores some collection numbers, decided up to 1987, in shapes the labelled prefix never
   * reaches: zero-padded ("VwSlg 0017 F/1947"), a dotted label ("VwSlg. 1485 A/1950"), the letter
   * after the slash ("VwSlg 544 /F1952", "VwSlg 10414/A"), two spaces, which RIS collapses in the
   * filter value ("VwSlg 64  A/1947"), or no part letter at all ("VwSlg 9766/79"). Each fallback
   * fixture is the live page "*<n>*" plus the cited year's decision window returns (2026-11-09).
   */
  const fallback = (key: string) => `search-vwgh-vwslg-fallback-${key}.json`;
  const ZERO = 'search-zero-hits.json';
  const recipe = (n: string, year: string) =>
    `ris_search_case_law court: vwgh, collection_number: "*${n}*", decided_from: "${year}-01-01", decided_to: "${year}-12-31"`;
  const bothMissed = (cited: string, filter: string, n: string, year: string) =>
    `No decision for ${cited} — Sammlungsnummer "${filter}" matched nothing, and "*${n}*" decided ${year}-01-01 to ${year}-12-31, which finds the number in any shape VwGH stores it, matched no row naming that cite. Verify the number, the part letter (A administrative, F finance), and the year against the cite. Keyword fallback: ris_search_case_law court: vwgh with query.`;

  /** Answer the first search with `first` and the fallback with `second`, then resolve. */
  async function resolveTwice(citation: string, first: string, second: string | RisSearchResult) {
    searchCaseLaw
      .mockResolvedValueOnce(page(first))
      .mockResolvedValueOnce(typeof second === 'string' ? page(second) : second);
    return await lookup({ citation });
  }

  // [citation, first page, filter sent first, number, window year, picked document, its Sammlungsnummer, alternatives]
  const ISSUE_CITES = [
    [
      'VwSlg 17 F/1947',
      ZERO,
      'VwSlg 17 F*',
      '17',
      '1947',
      'JWR_1946000335_19470627X01',
      'VwSlg 0017 F/1947',
      2,
    ],
    [
      'VwSlg 1485 A/1950',
      ZERO,
      'VwSlg 1485 A*',
      '1485',
      '1950',
      'JWT_1948001669_19500603X00',
      'VwSlg. 1485 A/1950',
      2,
    ],
    [
      'VwSlg 544 F/1952',
      ZERO,
      'VwSlg 544 F*',
      '544',
      '1952',
      'JWR_1950000787_19520208X01',
      'VwSlg 544 /F1952',
      1,
    ],
    [
      'VwSlg 64 A/1947',
      ZERO,
      'VwSlg 64 A*',
      '64',
      '1947',
      'JWR_1947000037_19470217X01',
      'VwSlg 64  A/1947',
      1,
    ],
    [
      'VwSlg 296/1948',
      'search-vwgh-vwslg-296.json',
      'VwSlg 296 *',
      '296',
      '1948',
      'JWR_1947000157_19480128X01',
      'VwSlg 0296/1948',
      undefined,
    ],
    [
      'VwSlg 1809/50',
      'search-vwgh-vwslg-1809.json',
      'VwSlg 1809 *',
      '1809',
      '1950',
      'JWT_1950001078_19501206X00',
      'VwSlg 1809/50',
      1,
    ],
    [
      'VwSlg 10414 A/1981',
      ZERO,
      'VwSlg 10414 A*',
      '10414',
      '1981',
      'JWT_1980001826_19810406X00',
      'VwSlg 10414/A',
      1,
    ],
    [
      'VwSlg 9766 A/1979',
      ZERO,
      'VwSlg 9766 A*',
      '9766',
      '1979',
      'JWR_1977001920_19790214X01',
      'VwSlg 9766/79',
      2,
    ],
  ] as const;

  it.each(ISSUE_CITES)(
    '"%s" resolves in two searches on one budget — %s first, then "*<n>*" in the cited year',
    async (citation, first, filter, n, year, documentNumber, stored, alternatives) => {
      const result = await resolveTwice(citation, first, fallback(`${n}-${year}`));
      expect(searchCaseLaw.mock.calls.map(([params]) => params)).toEqual([
        { collectionNumber: filter, court: 'vwgh', pageSize: 100 },
        {
          collectionNumber: `*${n}*`,
          court: 'vwgh',
          decidedFrom: `${year}-01-01`,
          decidedTo: `${year}-12-31`,
          pageSize: 100,
        },
      ]);
      // Both searches draw on the one budget the lookup created (#85).
      expect(searchCaseLaw.mock.calls[1]?.[2]).toBe(searchCaseLaw.mock.calls[0]?.[2]);
      expect(result.found).toBe(true);
      expect(result.kind).toBe('collection_number');
      expect(documentNumberOf(result)).toBe(documentNumber);
      expect((result.record as { collection_number: string }).collection_number).toBe(stored);
      expect(result.alternatives_count).toBe(alternatives);
      const more =
        alternatives === undefined
          ? ''
          : ` ${alternatives} more matched — list them with ${recipe(n, year)}.`;
      expect(result.resolution_note).toBe(
        `Resolved via ris_search_case_law (Vwgh) — Sammlungsnummer "*${n}*" decided ${year}-01-01 to ${year}-12-31, after "${filter}" matched no decision of ${year}.${more}`,
      );
    },
  );

  it('the eight resolve through the real service, the second request on the wire as "*<n>*" with the year window and a 100-hit page', async () => {
    const actual = await vi.importActual<typeof import('@/services/ris/ris-service.js')>(
      '@/services/ris/ris-service.js',
    );
    const realService = new actual.RisService('ris-austria-mcp-server/test');
    searchCaseLaw.mockImplementation((...args: Parameters<typeof realService.searchCaseLaw>) =>
      realService.searchCaseLaw(...args),
    );
    try {
      for (const [citation, first, , n, year, documentNumber] of ISSUE_CITES) {
        const answers = [first, fallback(`${n}-${year}`)];
        const fetchMock = vi.fn((_url: unknown) =>
          Promise.resolve(
            new Response(JSON.stringify(fixture(answers[fetchMock.mock.calls.length - 1]!))),
          ),
        );
        vi.stubGlobal('fetch', fetchMock);
        const result = await lookup({ citation });
        expect(fetchMock, citation).toHaveBeenCalledTimes(2);
        expect(documentNumberOf(result), citation).toBe(documentNumber);
        const second = new URL(String(fetchMock.mock.calls[1]?.[0]));
        expect(Object.fromEntries(second.searchParams), citation).toEqual({
          Applikation: 'Vwgh',
          DokumenteProSeite: 'OneHundred',
          'Dokumenttyp.SucheInEntscheidungstexten': 'true',
          'Dokumenttyp.SucheInRechtssaetzen': 'true',
          EntscheidungsdatumBis: `${year}-12-31`,
          EntscheidungsdatumVon: `${year}-01-01`,
          Sammlungsnummer: `*${n}*`,
        });
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('never picks a fallback row that names another number — "VwSlg 170 A/1947" for "VwSlg 17 F/1947"', async () => {
    const base = page(fallback('17-1947'));
    const otherNumber = base.hits.filter(
      (hit) =>
        hit.metadata.controller === 'Judikatur' &&
        hit.metadata.collectionNumber === 'VwSlg 170 A/1947',
    );
    expect(otherNumber).toHaveLength(2);
    const result = await resolveTwice('VwSlg 17 F/1947', ZERO, {
      ...base,
      hits: otherNumber,
      total: 2,
    });
    expect(result).toEqual({
      found: false,
      kind: 'collection_number',
      guidance: bothMissed('VwSlg 17 F/1947', 'VwSlg 17 F*', '17', '1947'),
    });
  });

  it('never picks a fallback row whose part letter contradicts the cite, naming it instead', async () => {
    // The page holds "VwSlg 0017 F/1947"; the cite names the A series.
    const result = await resolveTwice('VwSlg 17 A/1947', ZERO, fallback('17-1947'));
    expect(result).toEqual({
      found: false,
      kind: 'collection_number',
      guidance: `No decision for VwSlg 17 A/1947 — Sammlungsnummer "VwSlg 17 A*" matched nothing, and "*17*" decided 1947-01-01 to 1947-12-31 matched VwSlg 0017 F/1947, which names the cited number and year under another part letter. Verify the part letter (A administrative, F finance) against the cite; if VwSlg 17 F/1947 is the decision meant, retry with that cite. All matches: ${recipe('17', '1947')}.`,
    });
  });

  it('names both filters when neither finds the invented "VwSlg 99999 A/2010"', async () => {
    const result = await resolveTwice('VwSlg 99999 A/2010', ZERO, fallback('99999-2010'));
    expect(searchCaseLaw).toHaveBeenCalledTimes(2);
    expect(result).toEqual({
      found: false,
      kind: 'collection_number',
      guidance: bothMissed('VwSlg 99999 A/2010', 'VwSlg 99999 A*', '99999', '2010'),
    });
    expect(result.guidance).not.toContain('already carries');
  });

  it('windows a two-digit year as the latest year ending in those digits', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-09T12:00:00Z'));
    try {
      for (const [cited, year] of [
        ['50', '1950'],
        ['10', '2010'],
        ['26', '2026'],
        ['27', '1927'],
      ] as const) {
        searchCaseLaw.mockReset();
        searchCaseLaw.mockResolvedValue(zeroHits());
        await lookup({ citation: `VwSlg 100 A/${cited}` });
        expect(searchCaseLaw.mock.calls[1]?.[0], cited).toMatchObject({
          decidedFrom: `${year}-01-01`,
          decidedTo: `${year}-12-31`,
        });
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['VwSlg 1485 A', 'VwSlg 1485 A*', 'VwSlg 1485 A'],
    ['VwSlg 1485', 'VwSlg 1485 *', 'VwSlg 1485'],
    // A year of neither four nor two digits names no window to search.
    ['VwSlg 1485 A/195', 'VwSlg 1485 A*', 'VwSlg 1485 A'],
  ])(
    '"%s" misses in one search and names "*<n>*" with a date window as the retry',
    async (citation, filter, retry) => {
      searchCaseLaw.mockResolvedValue(zeroHits());
      const result = await lookup({ citation });
      expect(searchCaseLaw).toHaveBeenCalledTimes(1);
      expect(result).toEqual({
        found: false,
        kind: 'collection_number',
        guidance: `No decision for ${citation} — Sammlungsnummer "${filter}" matched nothing. VwGH stores some older cites in other shapes ("VwSlg 0017 F/1947", "VwSlg. 1485 A/1950", "VwSlg 10414/A") that only "*1485*" reaches, and on its own that filter matches every number holding those digits: cite the decision year ("${retry}/<year>"), which runs it here, or run it for that year — ris_search_case_law court: vwgh, collection_number: "*1485*", decided_from: "<year>-01-01", decided_to: "<year>-12-31".`,
      });
    },
  );

  /** The live "*64*" page for 1947 plus one more decision stored as `stored`, decided 1947-05-05. */
  function withAnotherDecision(stored: string): RisSearchResult {
    const base = page(fallback('64-1947'));
    const first = base.hits[0]!;
    const another = {
      ...first,
      documentNumber: 'JWR_1947000999_19470505X01',
      metadata: {
        ...first.metadata,
        collectionNumber: stored,
        decisionDate: '1947-05-05',
      } as RisHit['metadata'],
    };
    return { ...base, hits: [...base.hits, another], total: base.total + 1 };
  }

  it.each([
    [
      'VwSlg 64/1947',
      'VwSlg 64 *',
      'VwSlg 64 F/1947',
      'VwGH runs two collection series that reuse numbers (A administrative, F finance), so the part letter is what picks one — retry with the full cite.',
    ],
    [
      'VwSlg 64 A/1947',
      'VwSlg 64 A*',
      'VwSlg 64/1947',
      'None of them contradicts the cited number, part letter, or year as VwGH stores it, so compare each against the cite.',
    ],
  ])(
    '"%s" whose fallback page names two decisions is not resolved to either',
    async (citation, filter, stored, picks) => {
      const result = await resolveTwice(citation, ZERO, withAnotherDecision(stored));
      expect(result).toEqual({
        found: false,
        kind: 'collection_number',
        guidance: `${citation} names more than one decision — Sammlungsnummer "${filter}" matched no decision of 1947, and "*64*" decided 1947-01-01 to 1947-12-31 matched VwSlg 64  A/1947 and ${stored}. ${picks} All matches: ${recipe('64', '1947')}.`,
      });
    },
  );

  it('renders a fallback resolution and a two-filter miss on both surfaces', async () => {
    searchCaseLaw
      .mockResolvedValueOnce(zeroHits())
      .mockResolvedValueOnce(page(fallback('1485-1950')));
    const found = await runToolContract(risLookupCitation, { citation: 'VwSlg 1485 A/1950' });
    const structured = found.structuredContent as { record: object; resolution_note: string };
    expect(structured).toMatchObject({ alternatives_count: 2, found: true });
    expectRecordRendered(contentText(found), structured.record);
    expect(readCommonMark(contentText(found))).toContain(
      `⟨strong⟩resolution_note⟨/strong⟩: ${structured.resolution_note}`,
    );

    searchCaseLaw.mockReset();
    searchCaseLaw.mockResolvedValue(zeroHits());
    const missed = await runToolContract(risLookupCitation, { citation: 'VwSlg 99999 A/2010' });
    const { guidance } = missed.structuredContent as { guidance: string };
    expect(guidance).toBe(bothMissed('VwSlg 99999 A/2010', 'VwSlg 99999 A*', '99999', '2010'));
    expect(readCommonMark(contentText(missed))).toBe(
      `⟨strong⟩found⟨/strong⟩: false\n⟨strong⟩kind⟨/strong⟩: collection_number\n\n${guidance}`,
    );
  });

  const unavailable = (key: string) =>
    ` The second search for the other shapes VwGH stores old cites in, Sammlungsnummer "*${key}*" decided 1950-01-01 to 1950-12-31, failed — RIS was unavailable — so retry the same citation shortly.`;
  const lateFallback = (key: string, year: string) =>
    ` The second search for the other shapes VwGH stores old cites in, Sammlungsnummer "*${key}*" decided ${year}-01-01 to ${year}-12-31, failed — RIS did not answer in time — so retry the same citation shortly.`;

  it('answers from the first search, the failure disclosed, when RIS fails the fallback', async () => {
    searchCaseLaw
      .mockResolvedValueOnce(zeroHits())
      .mockRejectedValueOnce(serviceUnavailable('RIS returned HTTP 503.'));
    const zero = await lookup({ citation: 'VwSlg 1485 A/1950' });
    expect(zero).toEqual({
      found: false,
      kind: 'collection_number',
      guidance: `No decision for VwSlg 1485 A/1950 — Sammlungsnummer "VwSlg 1485 A*" matched nothing.${unavailable('1485')} Keyword fallback: ris_search_case_law court: vwgh with query.`,
    });

    searchCaseLaw
      .mockResolvedValueOnce(page('search-vwgh-vwslg-1809.json'))
      .mockRejectedValueOnce(timeout('RisService.search:Judikatur exceeded its deadline.'));
    const otherYear = await lookup({ citation: 'VwSlg 1809/50' });
    expect(otherYear).toEqual({
      found: false,
      kind: 'collection_number',
      guidance: `No decision for VwSlg 1809/50 — Sammlungsnummer "VwSlg 1809 *" matched VwSlg 1809 F/1958, dated another year by both its decision date and its Sammlungsnummer. Verify the year against the cite; if VwSlg 1809 F/1958 is the decision meant, retry with that cite. All matches: ris_search_case_law court: vwgh, collection_number: "VwSlg 1809 *".${lateFallback('1809', '1950')}`,
    });
  });

  it('says a retry will not help when RIS answers the fallback the same way every time', async () => {
    searchCaseLaw.mockResolvedValueOnce(zeroHits()).mockRejectedValueOnce(
      serviceUnavailable('RIS at https://data.bka.gv.at answered with a redirect loop.', {
        reason: 'too_many_redirects',
        retryable: false,
      }),
    );
    const zero = await lookup({ citation: 'VwSlg 1485 A/1950' });
    expect(zero).toEqual({
      found: false,
      kind: 'collection_number',
      guidance: `No decision for VwSlg 1485 A/1950 — Sammlungsnummer "VwSlg 1485 A*" matched nothing. The second search for the other shapes VwGH stores old cites in, Sammlungsnummer "*1485*" decided 1950-01-01 to 1950-12-31, failed — RIS answers it the same way every time — so retrying will not help. Keyword fallback: ris_search_case_law court: vwgh with query.`,
    });
  });

  it('keeps a cancellation during the fallback a cancellation', async () => {
    const controller = new AbortController();
    searchCaseLaw.mockResolvedValueOnce(zeroHits()).mockImplementationOnce(() => {
      controller.abort();
      return Promise.reject(
        new McpError(JsonRpcErrorCode.RequestCancelled, 'fetch GET … was aborted.'),
      );
    });
    const err = await captureError(
      risLookupCitation.handler(
        risLookupCitation.input.parse({ citation: 'VwSlg 1485 A/1950' }),
        createMockContext({ errors: risLookupCitation.errors, signal: controller.signal }),
      ),
    );
    expect(err.code).toBe(JsonRpcErrorCode.RequestCancelled);
  });

  // A failure that would degrade is still the caller's once it cancelled: never a degraded answer.
  it.each([
    [
      'unavailable',
      () => serviceUnavailable('RIS returned HTTP 503.'),
      JsonRpcErrorCode.ServiceUnavailable,
      'upstream_error',
    ],
    [
      'timed out',
      () => timeout('RisService.search:Judikatur exceeded its deadline.'),
      JsonRpcErrorCode.Timeout,
      'upstream_timeout',
    ],
  ] as const)(
    'rethrows a fallback that failed as %s after the caller cancelled',
    async (_label, failure, code, reason) => {
      const controller = new AbortController();
      searchCaseLaw.mockResolvedValueOnce(zeroHits()).mockImplementationOnce(() => {
        controller.abort();
        return Promise.reject(failure());
      });
      const err = await captureError(
        risLookupCitation.handler(
          risLookupCitation.input.parse({ citation: 'VwSlg 1485 A/1950' }),
          createMockContext({ errors: risLookupCitation.errors, signal: controller.signal }),
        ),
      );
      expect(err.code).toBe(code);
      expect(err.data).toMatchObject({ reason });
    },
  );

  it('rethrows a fallback failure other than unavailable or timed out', async () => {
    searchCaseLaw
      .mockResolvedValueOnce(zeroHits())
      .mockRejectedValueOnce(new McpError(JsonRpcErrorCode.InternalError, 'unexpected reply'));
    const err = await captureError(lookup({ citation: 'VwSlg 1485 A/1950' }));
    expect(err.code).toBe(JsonRpcErrorCode.InternalError);
    expect(err.message).toBe('unexpected reply');
  });

  it('settles inside the lookup’s one budget when the fallback never answers (#85)', async () => {
    // The first search answers, empty, 39 s in; the fallback gets the 9 s left, never more.
    const actual = await vi.importActual<typeof import('@/services/ris/ris-service.js')>(
      '@/services/ris/ris-service.js',
    );
    const realService = new actual.RisService('ris-austria-mcp-server/test');
    const fetchMock = vi.fn(
      (_url: unknown, init: { signal?: AbortSignal }) =>
        new Promise<Response>((resolve, reject) => {
          const answer = fetchMock.mock.calls.length === 1 ? ZERO : undefined;
          const timer =
            answer === undefined
              ? undefined
              : setTimeout(() => resolve(new Response(JSON.stringify(fixture(answer)))), 39_000);
          init.signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(init.signal?.reason as Error);
          });
        }),
    );
    try {
      vi.stubGlobal('fetch', fetchMock);
      searchCaseLaw.mockImplementation((params, ctx, budget) =>
        realService.searchCaseLaw(params, ctx, budget),
      );
      vi.useFakeTimers();
      const t0 = Date.now();
      let settledAfterMs = Number.NaN;
      const pending = runToolContract(risLookupCitation, { citation: 'VwSlg 1485 A/1950' }).then(
        (result) => {
          settledAfterMs = Date.now() - t0;
          return result;
        },
      );
      await vi.advanceTimersByTimeAsync(120_000);
      const result = await pending;

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(settledAfterMs).toBe(48_000);
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toEqual({
        found: false,
        kind: 'collection_number',
        guidance: `No decision for VwSlg 1485 A/1950 — Sammlungsnummer "VwSlg 1485 A*" matched nothing.${lateFallback('1485', '1950')} Keyword fallback: ris_search_case_law court: vwgh with query.`,
      });
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('describes the second search on the lookup, citation_formats, and the case-law collection_number field', () => {
    const collection = RIS_CITATION_FORMATS.find((format) => format.kind === 'collection_number');
    const field = risSearchCaseLaw.input.shape.collection_number.description ?? '';
    for (const surface of [risLookupCitation.description, collection?.resolvesVia ?? '', field]) {
      expect(surface).toContain('"*1485*"');
      expect(surface).toContain('VwSlg. 1485 A/1950');
    }
  });
});

describe('risLookupCitation — a VwSlg cite whose second search finds it under the other part letter names that row', () => {
  /*
   * The fallback pages are the live "*<n>*" captures for the cited year (2026-11-09); the first
   * search answers zero hits, the case the hint covers. A row naming the cited number and year
   * under a part letter the cite contradicts is never picked — the A and F series reuse numbers —
   * but it is the likeliest decision meant, so the miss names it and the cite to retry with, as
   * the year-mismatch guidance names the cite of another year.
   */
  const fallback = (key: string) => `search-vwgh-vwslg-fallback-${key}.json`;
  const ZERO = 'search-zero-hits.json';
  const allMatches = (n: string, year: string) =>
    `All matches: ris_search_case_law court: vwgh, collection_number: "*${n}*", decided_from: "${year}-01-01", decided_to: "${year}-12-31".`;
  /** The miss for a cite whose second search matched `stored` (rows of the cited number and year). */
  const otherLetter = (
    cited: string,
    filter: string,
    n: string,
    year: string,
    stored: string,
    retry: string,
  ) =>
    `No decision for ${cited} — Sammlungsnummer "${filter}" matched nothing, and "*${n}*" decided ${year}-01-01 to ${year}-12-31 matched ${stored}, ${stored.includes(' and ') ? 'each naming' : 'which names'} the cited number and year under another part letter. Verify the part letter (A administrative, F finance) against the cite; ${retry}. ${allMatches(n, year)}`;

  async function resolveTwice(
    citation: string,
    first: string | RisSearchResult,
    second: string | RisSearchResult,
  ) {
    searchCaseLaw
      .mockResolvedValueOnce(typeof first === 'string' ? page(first) : first)
      .mockResolvedValueOnce(typeof second === 'string' ? page(second) : second);
    return await lookup({ citation });
  }

  /** The live "*17*" page for 1947 plus one row storing `stored`, decided `decided`. */
  function seventeenWith(stored: string, decided = '1947-03-03'): RisSearchResult {
    const base = page(fallback('17-1947'));
    const first = base.hits[0]!;
    const added = {
      ...first,
      documentNumber: 'JWR_1947000999_19470303X01',
      metadata: {
        ...first.metadata,
        collectionNumber: stored,
        decisionDate: decided,
      } as RisHit['metadata'],
    };
    return { ...base, hits: [...base.hits, added], total: base.total + 1 };
  }

  it('"VwSlg 17 A/1947" names the stored "VwSlg 0017 F/1947" and the F cite, on both surfaces', async () => {
    searchCaseLaw
      .mockResolvedValueOnce(page(ZERO))
      .mockResolvedValueOnce(page(fallback('17-1947')));
    const result = await runToolContract(risLookupCitation, { citation: 'VwSlg 17 A/1947' });
    expect(searchCaseLaw).toHaveBeenCalledTimes(2);
    const guidance = otherLetter(
      'VwSlg 17 A/1947',
      'VwSlg 17 A*',
      '17',
      '1947',
      'VwSlg 0017 F/1947',
      'if VwSlg 17 F/1947 is the decision meant, retry with that cite',
    );
    expect(result.structuredContent).toEqual({ found: false, kind: 'collection_number', guidance });
    expect(readCommonMark(contentText(result))).toBe(
      `⟨strong⟩found⟨/strong⟩: false\n⟨strong⟩kind⟨/strong⟩: collection_number\n\n${guidance}`,
    );
  });

  // [citation, filter sent first, number, year, the fallback page's stored value, the cite to retry with]
  it.each([
    // The letter after the slash, and no year: dated by its decision date.
    [
      'VwSlg 10414 F/1981',
      'VwSlg 10414 F*',
      '10414',
      '1981',
      'VwSlg 10414/A',
      'VwSlg 10414 A/1981',
    ],
    // A dotted label; the cite's thousands dot is kept as cited.
    [
      'VwSlg 1.485 F/1950',
      'VwSlg 1485 F*',
      '1485',
      '1950',
      'VwSlg. 1485 A/1950',
      'VwSlg 1.485 A/1950',
    ],
  ])(
    '"%s" names the row stored under the other letter and the cite carrying it',
    async (citation, filter, n, year, stored, retry) => {
      const result = await resolveTwice(citation, ZERO, fallback(`${n}-${year}`));
      expect(searchCaseLaw).toHaveBeenCalledTimes(2);
      expect(result).toEqual({
        found: false,
        kind: 'collection_number',
        guidance: otherLetter(
          citation,
          filter,
          n,
          year,
          stored,
          `if ${retry} is the decision meant, retry with that cite`,
        ),
      });
    },
  );

  it('names each row when two stored values carry the number and year under the other letter', async () => {
    const result = await resolveTwice('VwSlg 17 A/1947', ZERO, seventeenWith('VwSlg 17 F/1947'));
    expect(result.guidance).toBe(
      otherLetter(
        'VwSlg 17 A/1947',
        'VwSlg 17 A*',
        '17',
        '1947',
        'VwSlg 0017 F/1947 and VwSlg 17 F/1947',
        'if VwSlg 17 F/1947 is the decision meant, retry with that cite',
      ),
    );
  });

  it('leaves the retry to the caller when the rows carry two letters the cite contradicts', async () => {
    const result = await resolveTwice('VwSlg 17 B/1947', ZERO, seventeenWith('VwSlg 17 A/1947'));
    expect(result.guidance).toBe(
      otherLetter(
        'VwSlg 17 B/1947',
        'VwSlg 17 B*',
        '17',
        '1947',
        'VwSlg 0017 F/1947 and VwSlg 17 A/1947',
        'retry with the cite of the decision meant',
      ),
    );
  });

  it('keeps the both-filters text when the other-letter row is of another year', async () => {
    // The 1947 page answers a 1948 window: "VwSlg 0017 F/1947" names neither the letter nor the year.
    const result = await resolveTwice('VwSlg 17 A/1948', ZERO, fallback('17-1947'));
    expect(result.guidance).toBe(
      'No decision for VwSlg 17 A/1948 — Sammlungsnummer "VwSlg 17 A*" matched nothing, and "*17*" decided 1948-01-01 to 1948-12-31, which finds the number in any shape VwGH stores it, matched no row naming that cite. Verify the number, the part letter (A administrative, F finance), and the year against the cite. Keyword fallback: ris_search_case_law court: vwgh with query.',
    );
  });

  /** A first page holding only "VwSlg 17 A/1950", the cited letter in another year. */
  function seventeenA1950(): RisSearchResult {
    const base = page(fallback('17-1947'));
    const row = base.hits[2]!;
    return {
      ...base,
      hits: [
        {
          ...row,
          metadata: {
            ...row.metadata,
            collectionNumber: 'VwSlg 17 A/1950',
            decisionDate: '1950-05-05',
          } as RisHit['metadata'],
        },
      ],
      total: 1,
    };
  }
  const YEAR_MISMATCH_17 =
    'No decision for VwSlg 17 A/1947 — Sammlungsnummer "VwSlg 17 A*" matched VwSlg 17 A/1950, dated another year by both its decision date and its Sammlungsnummer. Verify the year against the cite; if VwSlg 17 A/1950 is the decision meant, retry with that cite. All matches: ris_search_case_law court: vwgh, collection_number: "VwSlg 17 A*".';

  it('keeps the year-mismatch text byte-identical when the fallback holds no other-letter row', async () => {
    // The live "*17*" page for 1947 without its "VwSlg 0017 F/1947" row: the "VwSlg 170 A/1947" bleed.
    const base = page(fallback('17-1947'));
    const bleed = base.hits.filter(
      (hit) =>
        hit.metadata.controller === 'Judikatur' &&
        hit.metadata.collectionNumber === 'VwSlg 170 A/1947',
    );
    expect(bleed).toHaveLength(2);
    const result = await resolveTwice('VwSlg 17 A/1947', seventeenA1950(), {
      ...base,
      hits: bleed,
      total: 2,
    });
    expect(searchCaseLaw).toHaveBeenCalledTimes(2);
    expect(result).toEqual({
      found: false,
      kind: 'collection_number',
      guidance: YEAR_MISMATCH_17,
    });
  });

  it('"VwSlg 544 A/1952" adds the "VwSlg 544 /F1952" row to the year-mismatch text, on both surfaces', async () => {
    // Both pages live: "VwSlg 544 A*" holds VwSlg 544 A/1948, "*544*" in 1952 VwSlg 544 /F1952.
    searchCaseLaw
      .mockResolvedValueOnce(page('search-vwgh-vwslg-544-a.json'))
      .mockResolvedValueOnce(page(fallback('544-1952')));
    const result = await runToolContract(risLookupCitation, { citation: 'VwSlg 544 A/1952' });
    expect(searchCaseLaw).toHaveBeenCalledTimes(2);
    const guidance =
      'No decision for VwSlg 544 A/1952 — Sammlungsnummer "VwSlg 544 A*" matched VwSlg 544 A/1948, dated another year by both its decision date and its Sammlungsnummer. Verify the year against the cite; if VwSlg 544 A/1948 is the decision meant, retry with that cite. All matches: ris_search_case_law court: vwgh, collection_number: "VwSlg 544 A*". The second search also matched VwSlg 544 /F1952, the cited number and year under another part letter — if VwSlg 544 F/1952 is the decision meant, retry with that cite.';
    expect(result.structuredContent).toEqual({
      found: false,
      kind: 'collection_number',
      guidance,
    });
    expect(readCommonMark(contentText(result))).toBe(
      `⟨strong⟩found⟨/strong⟩: false\n⟨strong⟩kind⟨/strong⟩: collection_number\n\n${guidance}`,
    );
  });

  it('names each other-letter row after the year-mismatch text', async () => {
    const result = await resolveTwice(
      'VwSlg 17 A/1947',
      seventeenA1950(),
      seventeenWith('VwSlg 17 F/1947'),
    );
    expect(result.guidance).toBe(
      `${YEAR_MISMATCH_17} The second search also matched VwSlg 0017 F/1947 and VwSlg 17 F/1947, each the cited number and year under another part letter — if VwSlg 17 F/1947 is the decision meant, retry with that cite.`,
    );
  });

  it('still resolves a row that names the cited letter beside one under the other', async () => {
    const result = await resolveTwice('VwSlg 17 A/1947', ZERO, seventeenWith('VwSlg 17 A/1947'));
    expect(result.found).toBe(true);
    expect(documentNumberOf(result)).toBe('JWR_1947000999_19470303X01');
  });

  it('states the other-letter miss on the lookup and citation_formats', () => {
    const collection = RIS_CITATION_FORMATS.find((format) => format.kind === 'collection_number');
    for (const surface of [risLookupCitation.description, collection?.resolvesVia ?? '']) {
      expect(surface).toContain('another part letter');
    }
  });
});

describe('risLookupCitation — the stored Sammlungsnummer reading stays linear in its length (#99)', () => {
  /**
   * Resolve "VwSlg 17 F/1947" against first and fallback pages whose one hit stores
   * `build(size)`, at each doubling size across a 64× span: every size stays under 250 ms of CPU
   * and the largest under 256× the smallest, ending the same way as the smallest.
   */
  async function expectLinearStoredReading(build: (size: number) => string, from = 5_000) {
    const base = page('search-vwgh-vwslg-fallback-17-1947.json');
    const at = (size: number) => ({
      ...base,
      hits: base.hits.slice(0, 1).map((hit) => ({
        ...hit,
        metadata: { ...hit.metadata, collectionNumber: build(size) } as RisHit['metadata'],
      })),
      total: 1,
    });
    const run = async (size: number) => {
      searchCaseLaw.mockReset();
      searchCaseLaw.mockResolvedValue(at(size));
      const { found, kind } = await lookup({ citation: 'VwSlg 17 F/1947' });
      return { found, kind, requests: searchCaseLaw.mock.calls.length };
    };
    const time = async (size: number) => {
      searchCaseLaw.mockReset();
      searchCaseLaw.mockResolvedValue(at(size));
      return await cpuMicros({ citation: 'VwSlg 17 F/1947' });
    };
    const expected = await run(from);
    await time(from); // warm-up
    const timings: number[] = [];
    for (let size = from; size <= from * 64; size *= 2) {
      expect(await run(size), `${size} chars`).toStrictEqual(expected);
      const micros = Math.min(await time(size), await time(size));
      expect(micros, `${size} chars`).toBeLessThan(250_000);
      timings.push(Math.max(micros, 1));
    }
    expect(timings.at(-1)! / timings[0]!).toBeLessThan(256);
  }

  it.each([
    ['a whitespace run after the label', (n: number) => `VwSlg${' '.repeat(n)}x`],
    ['a whitespace run after the number', (n: number) => `VwSlg 17${' '.repeat(n)}x`],
    ['a whitespace run before the slash', (n: number) => `VwSlg 17 F${' '.repeat(n)}/x`],
    ['a slash run', (n: number) => `VwSlg 17 F${' /'.repeat(Math.floor(n / 2))}`],
    ['a dot run inside the number', (n: number) => `VwSlg 1${'.'.repeat(n)}x`],
    ['one long line ending in a break', (n: number) => `${'§1 x'.repeat(Math.floor(n / 4))}\ny`],
    ['breaks throughout', (n: number) => `VwSlg 17${'  \r\n'.repeat(Math.floor(n / 4))}F/1947`],
  ])('%s', async (_shape, build) => {
    await expectLinearStoredReading(build, 1_250);
  });

  it('a run of leading zeros, across the full 5k–320k span', async () => {
    await expectLinearStoredReading((n) => `VwSlg ${'0'.repeat(n)}17 F/1947`);
  });
});

/** A real capture, normalized — the page the mocked service hands the tool. */
function page(name: string) {
  return parseSearchResponse(fixture(name));
}

/** A capture with every hit re-filed under `caseNumbers`. */
function pageCarrying(name: string, ...caseNumbers: string[]): RisSearchResult {
  const base = page(name);
  const hits = base.hits.map(
    (hit) => ({ ...hit, metadata: { ...hit.metadata, caseNumbers } }) as RisHit,
  );
  return { ...base, hits };
}

/** A consolidated-law capture with every hit's law fields, section label, or both replaced. */
function pageRefiled(
  name: string,
  fields: { abbreviation?: string | undefined; sectionLabel?: string; shortTitle?: string },
): RisSearchResult {
  const base = page(name);
  const hits = base.hits.map(
    (hit) => ({ ...hit, metadata: { ...hit.metadata, ...fields } }) as RisHit,
  );
  return { ...base, hits };
}

/** Resolve one citation against one mocked page and return the result. */
async function resolveAgainst(
  search: typeof searchLegislation,
  fixtureName: string,
  input: Record<string, unknown>,
) {
  search.mockResolvedValue(page(fixtureName));
  const ctx = createMockContext({ errors: risLookupCitation.errors });
  return await risLookupCitation.handler(risLookupCitation.input.parse(input), ctx);
}

/** The resolved record's document number. */
function documentNumberOf(result: { record?: object | undefined }): unknown {
  return (result.record as { document_number?: unknown } | undefined)?.document_number;
}

describe('joined provisions (#156)', () => {
  it.each([
    ['§ 1 Maß- und Eichgesetz', 'Maß- und Eichgesetz', '1'],
    ['§ 3 Steuer- und Zollkoordination 2004', 'Steuer- und Zollkoordination 2004', '3'],
    ['§ 5 F-VG 1948', 'F-VG 1948', '5'],
    ['StaatsanwaltschaftsG - StAG §35', 'StAG', '35'],
    ['DSG §6Abs1Z3litb', 'DSG', '6'],
    ['Vereinbarung gemäß Artikel 15a B-VG § 2', 'Vereinbarung gemäß Artikel 15a B-VG', '2'],
    ['§ 254 ABGB idF 2. ErwSchG', 'ABGB', '254'],
    ['§ 24 f GTelG 2012', 'GTelG 2012', '24f'],
  ])('keeps the law and number of %s', async (citation, title, sectionFrom) => {
    searchLegislation.mockResolvedValue(zeroHits());
    const result = await runToolContract(risLookupCitation, { citation });
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({ title, sectionFrom });
    expect(result.structuredContent).toMatchObject({ found: false });
    expect(contentText(result)).not.toContain('remainder was not resolved');
  });

  it.each([
    ['§§ 2 f AVRAG', 'AVRAG', '2', 'and following'],
    ['§§ 2 f. AVRAG', 'AVRAG', '2', 'and following'],
    ['ABGB §§ 2 f', 'ABGB', '2', 'and following'],
    ['§ 1295 ff ABGB', 'ABGB', '1295', 'and following'],
    ['§§ 6 ff. DSG', 'DSG', '6', 'and following'],
    ['§§ 1293 bis 1295 ABGB', 'ABGB', '1293', '1295'],
    ['ABGB §§ 1293-1295', 'ABGB', '1293', '1295'],
    ['§§ 24b–24h GTelG 2012', 'GTelG 2012', '24b', '24h'],
    ['§§ 6, 7 DSG', 'DSG', '6', '7'],
    ['§§ 6 und 7 DSG', 'DSG', '6', '7'],
    ['§§ 6 u 7 DSG', 'DSG', '6', '7'],
    ['§§ 6 sowie 7 DSG', 'DSG', '6', '7'],
    ['§§ 6 & 7 DSG', 'DSG', '6', '7'],
    ['§ 6 und § 7 DSG', 'DSG', '6', '7'],
    ['DSG §§ 6 und 7', 'DSG', '6', '7'],
    ['§ 6 Abs 1 und Abs 2 DSG', 'DSG', '6', 'Abs 2'],
    ['§ 6 Abs 1 oder 2 DSG', 'DSG', '6', 'oder 2'],
    ['§ 6 Abs 1&2 DSG', 'DSG', '6', '1&2'],
    ['§ 6 Abs 1&Abs 2 DSG', 'DSG', '6', '1&Abs 2'],
    ['§ 1 Abs 1–3 DSG', 'DSG', '1', 'Abs 1–3'],
    ['§ 1 Abs 1 - 3 DSG', 'DSG', '1', 'Abs 1 - 3'],
    ['§ 6 Abs 1 Z 1-9 KSchG', 'KSchG', '6', 'Abs 1 Z 1-9'],
    ['§ 6 Abs.1 lit. a-c DSG', 'DSG', '6', 'Abs.1 lit. a-c'],
    ['DSG § 1 Abs1-3', 'DSG', '1', 'Abs1-3'],
    ['§ 6 Satz 1-2 DSG', 'DSG', '6', 'Satz 1-2'],
    ['§§ 6, 24-25 DSG', 'DSG', '6', ', 24-25'],
    ['§§ 6, 24(1)(2) und 25 DSG', 'DSG', '6', ', 24(1)(2) und 25'],
    ['§ 6 Abs 1 lit a&b DSG', 'DSG', '6', 'a&b'],
    ['§ 4 Abs 1 lit a und b DSG', 'DSG', '4', 'und b'],
    ['§ 1 Z 1 bis 3 DSG', 'DSG', '1', 'bis 3'],
    ['§ 1 Abs 1 und 2 Maß- und Eichgesetz', 'Maß- und Eichgesetz', '1', 'und 2'],
    ['§ 1295 iVm § 1311 ABGB', 'ABGB', '1295', '1311'],
    ['§ 1295 in Verbindung mit § 1311 ABGB', 'ABGB', '1295', '1311'],
    ['§ 879 Abs 3 ABGB iVm § 6 KSchG', 'ABGB', '879', '§ 6 KSchG'],
    ['§ 1 UWG, § 2 ABGB', 'UWG', '1', '§ 2 ABGB'],
    ['§ 1 UWG & § 2 ABGB', 'UWG', '1', '§ 2 ABGB'],
    ['§ 1 UWG – § 2 ABGB', 'UWG', '1', '§ 2 ABGB'],
    ['§ 1 UWG - § 2 ABGB', 'UWG', '1', '§ 2 ABGB'],
    ['§ 1 UWG bis § 2 ABGB', 'UWG', '1', '§ 2 ABGB'],
    ['§§ 1 und 2 UWG iVm § 3 ABGB', 'UWG', '1', '§ 3 ABGB'],
    ['§ 6, § 7 DSG sowie § 8 ABGB', 'DSG', '6', '§ 8 ABGB'],
    ['§§ 6, 7 und 8 DSG iVm § 9 ABGB', 'DSG', '6', '7 und 8'],
    ['§§ 2 f. und 3 AVRAG', 'AVRAG', '2', 'und 3'],
    ['§§ 2 ff. AVRAG iVm § 8 DSG', 'AVRAG', '2', '§ 8 DSG'],
    ['§§ 2 und 3 Maß- und Eichgesetz', 'Maß- und Eichgesetz', '2', 'und 3'],
    ['§§ 24b–24h GTelG 2012 iVm § 1 DSG', 'GTelG 2012', '24b', '§ 1 DSG'],
    ['Art 6 iVm Art 8 EMRK', 'EMRK', '6', 'Art 8'],
    ['Art 6 und 8 EMRK', 'EMRK', '6', 'und 8'],
    ['§§ 6, 7 und 9 DSG', 'DSG', '6', '7 und 9'],
  ])('searches only the first provision of %s', async (citation, title, section, other) => {
    searchLegislation.mockResolvedValue(zeroHits());
    const result = await runToolContract(risLookupCitation, { citation });
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      title,
      sectionFrom: section,
      sectionTo: section,
    });
    expect(result.structuredContent).toMatchObject({
      found: false,
      guidance: expect.stringContaining(other),
    });
    expect(contentText(result)).toContain(other);
  });

  it.each([
    ['§ 24 f GTelG 2012', '24f'],
    ['§§ 2f AVRAG', '2f'],
    ['§ 6 u DSG', '6u'],
    ['§ 448 b ZPO', '448b'],
    ['Art 15 A B-VG', '15A'],
  ])('keeps the suffix of %s', async (citation, section) => {
    searchLegislation.mockResolvedValue(
      section === '24f'
        ? pageRefiled('search-brkons-gvg-section-5.json', {
            abbreviation: 'GTelG 2012',
            shortTitle: 'GTelG 2012',
            sectionLabel: '§ 24f',
          })
        : zeroHits(),
    );
    const result = await lookup({ citation });
    if (section === '24f') expect(result.found).toBe(true);
    expect(searchLegislation.mock.calls[0]?.[0].sectionFrom).toBe(section);
    expect(searchLegislation.mock.calls.every(([params]) => params.sectionFrom === section)).toBe(
      true,
    );
  });

  it.each([
    ['ABGB § 1295 f idF BGBl I 2010/28', '1295'],
    ['ABGB §§ 1 bis 2 idF BGBl I 2010/28', '1'],
    ['ABGB §§ 1 bis 2 aF', '1'],
  ])('retains the version caveat in %s', async (citation, section) => {
    if (section === '1295') searchLegislation.mockResolvedValueOnce(zeroHits());
    searchLegislation.mockResolvedValue(
      pageRefiled('search-brkons-gvg-section-5.json', {
        abbreviation: 'ABGB',
        sectionLabel: `§ ${section}`,
      }),
    );
    const result = await runToolContract(risLookupCitation, { citation });
    const caveat = 'version the cite names was not applied';
    expect(result.structuredContent).toMatchObject({
      found: true,
      resolution_note: expect.stringContaining(caveat),
    });
    expect(contentText(result)).toContain(caveat);
  });

  it('keeps a dotted f suffix and the first law’s version before later joins', async () => {
    searchLegislation.mockResolvedValue(
      pageRefiled('search-brkons-gvg-section-5.json', {
        abbreviation: 'AVRAG',
        sectionLabel: '§ 2f',
      }),
    );
    const result = await runToolContract(risLookupCitation, {
      citation: '§ 2 f. AVRAG idF BGBl I 2010/28 iVm § 3 DSG',
    });
    expect(searchLegislation).toHaveBeenCalledTimes(1);
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      title: 'AVRAG',
      sectionFrom: '2f',
    });
    expect(result.structuredContent).toMatchObject({ found: true });
    for (const text of ['version the cite names was not applied', '§ 3 DSG']) {
      expect(result.structuredContent).toMatchObject({
        resolution_note: expect.stringContaining(text),
      });
      expect(contentText(result)).toContain(text);
    }
  });

  it.each(['§ 1295 f ABGB', '§ 1295 f. ABGB'])(
    'tries a spaced f as a suffix first, then reads it as following on a miss in %s',
    async (citation) => {
      searchLegislation.mockResolvedValueOnce(zeroHits()).mockResolvedValueOnce(
        pageRefiled('search-brkons-gvg-section-5.json', {
          abbreviation: 'ABGB',
          sectionLabel: '§ 1295',
        }),
      );
      const result = await runToolContract(risLookupCitation, { citation });
      expect(searchLegislation.mock.calls.map(([params]) => params.sectionFrom)).toEqual([
        '1295f',
        '1295',
      ]);
      expect(searchLegislation.mock.calls[0]?.[2]).toBe(searchLegislation.mock.calls[1]?.[2]);
      expect(result.structuredContent).toMatchObject({
        found: true,
        resolution_note: expect.stringContaining('and following'),
      });
      expect(contentText(result)).toContain('and following');
    },
  );

  it('does not retry a spaced f on an upstream failure or an unread page', async () => {
    searchLegislation.mockRejectedValueOnce(timeout('RIS deadline'));
    const failure = await runToolContract(risLookupCitation, { citation: '§ 5 f DSG' });
    expect(failure.isError).toBe(true);
    expect(contentText(failure)).toContain('upstream_timeout');
    expect(searchLegislation).toHaveBeenCalledTimes(1);
    const page = pageRefiled('search-brkons-gvg-section-5.json', {
      abbreviation: 'DSG-DV',
      sectionLabel: '§ 5f',
    });
    searchLegislation.mockResolvedValue({ ...page, total: 101 });
    const partial = await lookup({ citation: '§ 5 f DSG' });
    expect(partial.guidance).toContain('Only the first');
    expect(searchLegislation).toHaveBeenCalledTimes(2);
  });

  it('does not retry an attached f after a miss', async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    await lookup({ citation: '§ 1295f ABGB' });
    expect(searchLegislation).toHaveBeenCalledTimes(1);
  });

  it('reports a failed second reading and propagates cancellation', async () => {
    searchLegislation.mockResolvedValueOnce(zeroHits()).mockRejectedValueOnce(timeout('deadline'));
    const input = risLookupCitation.input.parse({ citation: '§ 1295 f ABGB' });
    const result = await runToolContract(risLookupCitation, input);
    expect(result.structuredContent).toMatchObject({
      found: false,
      guidance: expect.stringContaining('RIS did not answer in time'),
    });
    expect(contentText(result)).toContain('RIS did not answer in time');
    const controller = new AbortController();
    searchLegislation.mockResolvedValueOnce(zeroHits()).mockImplementationOnce(async () => {
      controller.abort();
      throw new McpError(JsonRpcErrorCode.RequestCancelled, 'Request cancelled');
    });
    const ctx = createMockContext({ errors: risLookupCitation.errors, signal: controller.signal });
    await expect(risLookupCitation.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.RequestCancelled,
    });
  });
});

describe('spaced letters, trailing ff, and dotted joiners (#168)', () => {
  it.each([
    ['§§ 5 und 6 a KSchG', 'und 6 a'],
    ['§ 5 iVm § 6 a KSchG', 'iVm § 6 a'],
    ['§ 5 i.V.m. § 6 a KSchG', 'i.V.m. § 6 a'],
  ])(
    'resolves %s to § 5 (NOR12031487) rather than § 5a (NOR40279527)',
    async (citation, omitted) => {
      searchLegislation.mockResolvedValue(page('search-brkons-kschg-section-5.json'));
      const result = await runToolContract(risLookupCitation, {
        citation,
        in_force_as_of: '2026-12-22',
      });
      expect(searchLegislation).toHaveBeenCalledTimes(1);
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
        title: 'KSchG',
        sectionFrom: '5',
        sectionTo: '5',
        sectionType: 'Paragraph',
      });
      expect(result.structuredContent).toMatchObject({
        found: true,
        kind: 'norm',
        record: { document_number: 'NOR12031487' },
        resolution_note: expect.stringContaining(omitted),
      });
      expect(contentText(result)).toContain('NOR12031487');
      expect(contentText(result)).toContain(omitted);
    },
  );

  it('returns found: false when the page only holds § 5a for §§ 5 und 6 a KSchG', async () => {
    const base = page('search-brkons-kschg-section-5.json');
    const only5a = base.hits.filter((h) => h.documentNumber === 'NOR40279527');
    searchLegislation.mockResolvedValue({ ...base, hits: only5a, total: only5a.length });
    const result = await runToolContract(risLookupCitation, {
      citation: '§§ 5 und 6 a KSchG',
      in_force_as_of: '2026-12-22',
    });
    expect(result.structuredContent).toMatchObject({
      found: false,
      kind: 'norm',
      guidance: expect.stringContaining('und 6 a'),
    });
    expect(contentText(result)).toContain('und 6 a');
  });

  it.each([
    ['§§ 5 a und 6 KSchG', 'NOR40279527', '5a', 'und 6'],
    ['§ 5 a iVm § 6 KSchG', 'NOR40279527', '5a', 'iVm § 6'],
    ['§§ 5 a, 6 b u. 7 c ff KSchG', 'NOR40279527', '5a', ', 6 b u. 7 c ff'],
  ])('resolves spaced first provision %s to %s', async (citation, docNumber, section, omitted) => {
    searchLegislation.mockResolvedValue(page('search-brkons-kschg-section-5.json'));
    const result = await runToolContract(risLookupCitation, {
      citation,
      in_force_as_of: '2026-12-22',
    });
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      title: 'KSchG',
      sectionFrom: section,
      sectionTo: section,
    });
    expect(result.structuredContent).toMatchObject({
      found: true,
      record: { document_number: docNumber },
      resolution_note: expect.stringContaining(omitted),
    });
    expect(contentText(result)).toContain(docNumber);
    expect(contentText(result)).toContain(omitted);
  });

  it.each([
    ['§ 1 Abs 2 ff DSG', 'search-brkons-dsg-section-1.json', 'NOR40139563', 'DSG', '1', 'Abs 2 ff'],
    ['§ 1 Abs 1-3 DSG', 'search-brkons-dsg-section-1.json', 'NOR40139563', 'DSG', '1', 'Abs 1-3'],
    ['§ 1(1)-(3) DSG', 'search-brkons-dsg-section-1.json', 'NOR40139563', 'DSG', '1', '(1)-(3)'],
    ['§§ 6, 24-25 DSG', 'search-brkons-dsg-section-6.json', 'NOR40195902', 'DSG', '6', ', 24-25'],
    [
      '§§ 6, 24-25(1)-(3) u. 26 ff DSG',
      'search-brkons-dsg-section-6.json',
      'NOR40195902',
      'DSG',
      '6',
      ', 24-25(1)-(3) u. 26 ff',
    ],
    ['§§ 6 bzw. 7 DSG', 'search-brkons-dsg-section-6.json', 'NOR40195902', 'DSG', '6', 'bzw. 7'],
  ])(
    'resolves %s against live capture %s',
    async (citation, fixtureName, docNumber, title, section, omitted) => {
      searchLegislation.mockResolvedValue(page(fixtureName));
      const result = await runToolContract(risLookupCitation, {
        citation,
        in_force_as_of: '2026-12-22',
      });
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
        title,
        sectionFrom: section,
        sectionTo: section,
      });
      expect(result.structuredContent).toMatchObject({
        found: true,
        record: { document_number: docNumber },
        resolution_note: expect.stringContaining(omitted),
      });
      expect(contentText(result)).toContain(docNumber);
      expect(contentText(result)).toContain(omitted);
    },
  );

  it.each<[string, string, string, 'Paragraph' | 'Artikel', string]>([
    ['§§ 2 und 3 f AVRAG', 'AVRAG', '2', 'Paragraph', 'und 3 f'],
    ['§§ 24 und 25 f GTelG 2012', 'GTelG 2012', '24', 'Paragraph', 'und 25 f'],
    ['§§ 5 und 6 a KSchG', 'KSchG', '5', 'Paragraph', 'und 6 a'],
    ['§§ 5 und 6 A KSchG', 'KSchG', '5', 'Paragraph', 'und 6 A'],
    ['§ 5 iVm § 6 a KSchG', 'KSchG', '5', 'Paragraph', 'iVm § 6 a'],
    ['§§ 1293, 1295 ff ABGB', 'ABGB', '1293', 'Paragraph', ', 1295 ff'],
    ['§§ 1293, 1295 ff. ABGB', 'ABGB', '1293', 'Paragraph', ', 1295 ff.'],
    ['§§ 1293, 1295 f ABGB', 'ABGB', '1293', 'Paragraph', ', 1295 f'],
    ['§§ 1293, 1295 f. ABGB', 'ABGB', '1293', 'Paragraph', ', 1295 f.'],
    ['§ 1295 iVm §§ 1323 ff ABGB', 'ABGB', '1295', 'Paragraph', 'iVm §§ 1323 ff'],
    ['§ 1 Abs 2 ff DSG', 'DSG', '1', 'Paragraph', 'Abs 2 ff'],
    ['§ 1 Abs 2 ff. DSG', 'DSG', '1', 'Paragraph', 'Abs 2 ff.'],
    ['§ 1 Abs 2 f DSG', 'DSG', '1', 'Paragraph', 'Abs 2 f'],
    ['§ 1 Abs 2 f. DSG', 'DSG', '1', 'Paragraph', 'Abs 2 f.'],
    ['§ 1 (2) ff DSG', 'DSG', '1', 'Paragraph', '(2) ff'],
    ['§ 1 (2)(3) ff DSG', 'DSG', '1', 'Paragraph', '(2)(3) ff'],
    ['§ 1295 i.V.m. § 1311 ABGB', 'ABGB', '1295', 'Paragraph', 'i.V.m. § 1311'],
    ['§ 1295 i. V. m. § 1311 ABGB', 'ABGB', '1295', 'Paragraph', 'i. V. m. § 1311'],
    ['§ 1295 iVm. § 1311 ABGB', 'ABGB', '1295', 'Paragraph', 'iVm. § 1311'],
    ['§§ 6 bzw. 7 DSG', 'DSG', '6', 'Paragraph', 'bzw. 7'],
    ['§§ 6 bzw 7 DSG', 'DSG', '6', 'Paragraph', 'bzw 7'],
    ['§§ 6 u. 7 DSG', 'DSG', '6', 'Paragraph', 'u. 7'],
    ['§ 6 u. § 7 DSG', 'DSG', '6', 'Paragraph', 'u. § 7'],
    ['§§ 5, 6 u. 7 DSG', 'DSG', '5', 'Paragraph', ', 6 u. 7'],
    ['§§ 5 a und 6 KSchG', 'KSchG', '5a', 'Paragraph', 'und 6'],
    ['§ 5 a iVm § 6 KSchG', 'KSchG', '5a', 'Paragraph', 'iVm § 6'],
    ['Art 15 A und Art 15 B B-VG', 'B-VG', '15A', 'Artikel', 'und Art 15 B'],
    ['§ 879 Abs 3 ABGB i.V.m. § 6 KSchG', 'ABGB', '879', 'Paragraph', '§ 6 KSchG'],
    ['§ 879 Abs 3 ABGB i. V. m. § 6 KSchG', 'ABGB', '879', 'Paragraph', '§ 6 KSchG'],
    ['§ 6 DSG bzw. § 7 ABGB', 'DSG', '6', 'Paragraph', '§ 7 ABGB'],
    ['§ 6 DSG u. § 7 ABGB', 'DSG', '6', 'Paragraph', '§ 7 ABGB'],
    ['DSG §§ 5 und 6 a', 'DSG', '5', 'Paragraph', 'und 6 a'],
    ['ABGB §§ 1293, 1295 ff', 'ABGB', '1293', 'Paragraph', ', 1295 ff'],
    ['ABGB § 1295 i. V. m. § 1311', 'ABGB', '1295', 'Paragraph', 'i. V. m. § 1311'],
    [
      '§§ 5 a und 6 b KSchG i. V. m. § 879 Abs 3 ABGB',
      'KSchG',
      '5a',
      'Paragraph',
      '§ 879 Abs 3 ABGB',
    ],
    ['§§ 24 b–24 h GTelG 2012', 'GTelG 2012', '24b', 'Paragraph', '–24 h'],
    ['§§ 24 b-24 h GTelG 2012', 'GTelG 2012', '24b', 'Paragraph', '-24 h'],
    ['§ 5 a Abs 2 ff KSchG', 'KSchG', '5a', 'Paragraph', 'Abs 2 ff'],
    ['§ 1295a f ABGB', 'ABGB', '1295a', 'Paragraph', 'and following'],
  ])(
    'searches first provision of %s and reports %s on both surfaces',
    async (citation, title, section, sectionType, detail) => {
      searchLegislation.mockResolvedValue(zeroHits());
      const result = await runToolContract(risLookupCitation, { citation });
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
        title,
        sectionFrom: section,
        sectionTo: section,
        sectionType,
      });
      expect(result.structuredContent).toMatchObject({
        found: false,
        kind: 'norm',
        guidance: expect.stringContaining(detail),
      });
      expect(contentText(result)).toContain(detail);
    },
  );

  it.each([
    ['ABGB § 1295 i.V.m. KSchG § 6', 'ABGB', '1295', 'KSchG § 6'],
    ['ABGB § 1295 i. V. m. KSchG § 6', 'ABGB', '1295', 'KSchG § 6'],
    ['ABGB § 1295 u. KSchG § 6', 'ABGB', '1295', 'KSchG § 6'],
    ['ABGB § 1295 bzw. KSchG § 6', 'ABGB', '1295', 'KSchG § 6'],
    ['ABGB § 1295 iVm. KSchG § 6', 'ABGB', '1295', 'KSchG § 6'],
    ['ABGB § 1295 iVm KSchG § 6', 'ABGB', '1295', 'KSchG § 6'],
    ['ABGB § 1295 und KSchG § 6', 'ABGB', '1295', 'KSchG § 6'],
  ])(
    'keeps the first provision and reports the joined second law in %s',
    async (citation, title, section, other) => {
      searchLegislation.mockResolvedValue(zeroHits());
      const result = await runToolContract(risLookupCitation, { citation });
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
        title,
        sectionFrom: section,
        sectionTo: section,
      });
      expect(result.structuredContent).toMatchObject({
        found: false,
        kind: 'norm',
        guidance: expect.stringContaining(other),
      });
      expect(contentText(result)).toContain(other);
      expect(contentText(result)).not.toContain('V. m.');
    },
  );

  it('does not leak a second norm idF clause onto the first abbreviation-first norm', async () => {
    searchLegislation.mockResolvedValue(page('search-brkons-dsg-section-1.json'));
    const result = await runToolContract(risLookupCitation, {
      citation: 'DSG § 1 i.V.m. MRG § 16 idF 3. WÄG',
      in_force_as_of: '2026-12-22',
    });
    expect(result.structuredContent).toMatchObject({
      found: true,
      resolution_note: expect.stringContaining('MRG § 16 idF 3. WÄG'),
    });
    expect(contentText(result)).not.toContain('version the cite names was not applied');
  });

  it.each([
    ['§§ 5 und 6 Lit. a DSG', 'DSG', '5'],
    ['§§ 5 und 6 z. 2 DSG', 'DSG', '5'],
    ['§§ 5 und 6 lit. A DSG', 'DSG', '5'],
    ['§§ 5 und 6 Abs 1A DSG', 'DSG', '5'],
    ['§§ 5 und 6 ZPO', 'ZPO', '5'],
    ['§§ 5 und 6 LitG', 'LitG', '5'],
  ])(
    'strips leading sub-provisions case-insensitively without clipping law names in %s',
    async (citation, title, section) => {
      searchLegislation.mockResolvedValue(zeroHits());
      const result = await runToolContract(risLookupCitation, { citation });
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
        title,
        sectionFrom: section,
        sectionTo: section,
        sectionType: 'Paragraph',
      });
      expect(result.structuredContent).toMatchObject({
        found: false,
        guidance: expect.stringContaining('und 6'),
      });
    },
  );

  it('retains version caveat alongside trailing ff and cross-law dotted i.V.m.', async () => {
    searchLegislation.mockResolvedValue(page('search-brkons-dsg-section-1.json'));
    const result = await runToolContract(risLookupCitation, {
      citation: '§ 1 Abs 2 ff DSG idF BGBl I 2018/24 i.V.m. § 2 ABGB',
      in_force_as_of: '2026-12-22',
    });
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      title: 'DSG',
      sectionFrom: '1',
      sectionTo: '1',
    });
    for (const expected of ['version the cite names was not applied', 'Abs 2 ff', '§ 2 ABGB']) {
      expect(result.structuredContent).toMatchObject({
        found: true,
        resolution_note: expect.stringContaining(expected),
      });
      expect(contentText(result)).toContain(expected);
    }
  });

  it.each<[string, string, string, 'Paragraph' | 'Artikel', string]>([
    ['Art 10 und 15 B-VG', 'B-VG', '10', 'Artikel', 'und 15'],
    ['§§ 1 und 2 F-VG 1948', 'F-VG 1948', '1', 'Paragraph', 'und 2'],
    ['§§ 5 und 6 Z 2 DSG', 'DSG', '5', 'Paragraph', 'und 6 Z 2'],
    ['§§ 5, 6 u 7 DSG', 'DSG', '5', 'Paragraph', ', 6 u 7'],
  ])(
    'preserves law and guards against false spaced-letter consumption in %s',
    async (citation, title, section, sectionType, omitted) => {
      searchLegislation.mockResolvedValue(zeroHits());
      const result = await runToolContract(risLookupCitation, { citation });
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
        title,
        sectionFrom: section,
        sectionTo: section,
        sectionType,
      });
      expect(result.structuredContent).toMatchObject({
        found: false,
        guidance: expect.stringContaining(omitted),
      });
      expect(contentText(result)).toContain(omitted);
    },
  );

  it.each([
    ['DSG § 1 lit i. ZPO § 2', 'DSG', '1', 'ZPO § 2'],
    ['DSG § 1 lit m. ZPO § 2', 'DSG', '1', 'ZPO § 2'],
    ['EO §85 Abs2 lit u. EO §86', 'EO', '85', 'EO §86'],
    ['EO §85 Abs2 lit. u. EO §86', 'EO', '85', 'EO §86'],
    ['EO §85 Abs2 Lit. u. EO §86', 'EO', '85', 'EO §86'],
  ])(
    'still splits real dot-joined chains after litera in %s',
    async (citation, title, section, other) => {
      searchLegislation.mockResolvedValue(zeroHits());
      const result = await runToolContract(risLookupCitation, { citation });
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
        title,
        sectionFrom: section,
        sectionTo: section,
      });
      expect(result.structuredContent).toMatchObject({
        found: false,
        guidance: expect.stringContaining(other),
      });
      expect(contentText(result)).toContain(other);
    },
  );
});

describe('dated case numbers (#159)', () => {
  it.each([
    ['VwGH 27.6.2022, Ra 2021/03/0328', 'Ra 2021/03/0328'],
    ['VwGH 27. Juni 2022, Ra 2021/03/0328', 'Ra 2021/03/0328'],
    ['VfGH 28.4.2026, G 178/2024', 'G 178/2024'],
    ['OGH vom 22.1.2022, 6 Ob 56/21k', '6 Ob 56/21k'],
    ['VwGH Ra 2021/03/0328 vom 27.6.2022', 'Ra 2021/03/0328'],
    ['6 Ob 56/21k (22.1.2022)', '6 Ob 56/21k'],
    ['BVwG 1.1.2020 W256 2227693-1', 'W256 2227693-1'],
    ['DSB 1.1.2020 2022-0.123.456', '2022-0.123.456'],
  ])('searches the bare number of %s', async (citation, caseNumber) => {
    searchCaseLaw.mockResolvedValue(zeroHits());
    await lookup({ citation });
    expect(searchCaseLaw.mock.calls[0]?.[0].caseNumber).toBe(caseNumber);
  });
  it('rejects an impossible date offline', async () => {
    expect((await lookup({ citation: 'OGH 31.2.2022, 6 Ob 56/21k' })).guidance).toContain(
      'no such calendar date',
    );
    expect(searchCaseLaw).not.toHaveBeenCalled();
  });
  it('filters decisions by date before picking the text', async () => {
    const base = page('search-justiz-1ob948-52-both.json');
    searchCaseLaw.mockResolvedValue(base);
    const result = await lookup({ citation: 'OGH 10. Dezember 1952, 1 Ob 948/52' });
    expect(documentNumberOf(result)).toBe('JJT_19521210_OGH0002_0010OB00948_5200000_000');
    expect(result.resolution_note).toContain('court: justiz');
    expect(result.resolution_note).not.toContain('decided_from');
  });
  it('checks the date listed for the cited number, even on a later headnote', async () => {
    const base = page('search-justiz-1ob948-52-both.json');
    const hits = base.hits.filter((hit) => hit.documentNumber.startsWith('JJR'));
    expect(hits).toHaveLength(1);
    searchCaseLaw.mockResolvedValue({ ...base, hits, total: 1 });
    const result = await runToolContract(risLookupCitation, {
      citation: 'OGH 10.12.1952, 1 Ob 948/52',
    });
    expect(result.structuredContent).toMatchObject({
      found: true,
      resolution_note: expect.stringContaining('1952-12-10'),
    });
    expect(contentText(result)).toContain('1952-12-10');
    const miss = await lookup({ citation: 'OGH 26.11.2025, 1 Ob 948/52' });
    expect(miss.guidance).toContain('1952-12-10');
  });
  it('leaves the date unchecked if no listed decision has a date for this case', async () => {
    const base = page('search-justiz-1ob948-52-both.json');
    const hits = base.hits.flatMap((hit) =>
      hit.metadata.controller === 'Judikatur' && hit.metadata.decisionDocumentType === 'Rechtssatz'
        ? [
            {
              ...hit,
              metadata: {
                ...hit.metadata,
                decisions: [{ caseNumber: '2 Ob 65/99', decisionDate: '2020-02-02' }],
              },
            },
          ]
        : [],
    );
    searchCaseLaw.mockResolvedValue({ ...base, hits, total: 1 });
    const result = await runToolContract(risLookupCitation, {
      citation: 'OGH 10.12.1952, 1 Ob 948/52',
    });
    expect(result.structuredContent).toMatchObject({
      found: true,
      resolution_note: expect.stringContaining('not checked'),
    });
    expect(contentText(result)).toContain('not checked');
  });
});

describe('dated case numbers with GZ label (#169)', () => {
  it.each([
    ['DSB 21.10.2026, GZ 2026-0.863.263', '2026-0.863.263', 'dsk'],
    ['DSB 21.10.2026, GZ: 2026-0.863.263', '2026-0.863.263', 'dsk'],
    ['DSB 21.10.2026, GZ. 2026-0.863.263', '2026-0.863.263', 'dsk'],
    ['DSB 21.10.2026, gz 2026-0.863.263', '2026-0.863.263', 'dsk'],
    ['DSB 21.10.2026, GZ:2026-0.863.263', '2026-0.863.263', 'dsk'],
    ['DSB 21.10.2026 GZ 2026-0.863.263', '2026-0.863.263', 'dsk'],
    ['VwGH 27.6.2022, GZ Ra 2021/03/0328', 'Ra 2021/03/0328', 'vwgh'],
    ['VwGH 27. Juni 2022, GZ: Ra 2021/03/0328', 'Ra 2021/03/0328', 'vwgh'],
    ['OGH vom 22.1.2022, GZ 6 Ob 56/21k', '6 Ob 56/21k', 'justiz'],
    ['VwGH 27.6.2022, GZ Ra 2021/03/0328 RS 3', 'Ra 2021/03/0328', 'vwgh', 'Ra 2021/03/0328'],
    ['VwGH 27.6.2022, GZ Ra 2021/03/0328 Rz 31', 'Ra 2021/03/0328', 'vwgh', 'Ra 2021/03/0328'],
    ['BVwG 1.1.2020, GZ W256-2227693-1', 'W256 2227693-1', 'bvwg', 'W256-2227693-1'],
  ])(
    'strips GZ after a leading date in %s',
    async (citation, caseNumber, court, cited = caseNumber) => {
      searchCaseLaw.mockResolvedValue(zeroHits());
      const result = await runToolContract(risLookupCitation, { citation });
      expect(searchCaseLaw.mock.calls[0]?.[0]).toMatchObject({ caseNumber, court });
      expect(result.structuredContent).toMatchObject({
        found: false,
        kind: 'case_number',
        guidance: expect.stringContaining(cited),
      });
      expect(contentText(result)).toContain(cited);
      expect(contentText(result)).not.toContain('GZ');
    },
  );

  it.each([
    [
      'DSB 7.9.2022, GZ 2022-0.560.569',
      'search-dsk-gz-trailing-space.json',
      'DSBT_20220907_2022_0_560_569__00',
      '2022-09-07',
    ],
    [
      'OGH vom 10.12.1952, GZ 1 Ob 948/52',
      'search-justiz-1ob948-52-both.json',
      'JJT_19521210_OGH0002_0010OB00948_5200000_000',
      '1952-12-10',
    ],
    [
      'VwGH 18.12.2025, GZ Ra 2023/21/0160 RS 3',
      'search-vwgh-ra-2023-21-0160-both.json',
      'JWR_2023210160_20251218L03',
      '2025-12-18',
    ],
    [
      'BVwG 14.10.2026, GZ W213-2337298-1',
      'search-bvwg-w213-2337298-1.json',
      'BVWGT_20261014_W213_2337298_1_00',
      '2026-10-14',
    ],
  ])(
    'resolves %s with date checking on both surfaces',
    async (citation, fixtureName, docNumber, isoDate) => {
      searchCaseLaw.mockResolvedValue(page(fixtureName));
      const result = await runToolContract(risLookupCitation, { citation });
      expect(result.structuredContent).toMatchObject({
        found: true,
        kind: 'case_number',
        record: { document_number: docNumber },
        resolution_note: expect.stringContaining(isoDate),
      });
      expect(contentText(result)).toContain(docNumber);
      expect(contentText(result)).toContain(isoDate);
    },
  );

  it('rejects a mismatched date and quotes the unlabelled number', async () => {
    searchCaseLaw.mockResolvedValue(page('search-dsk-gz-trailing-space.json'));
    const result = await runToolContract(risLookupCitation, {
      citation: 'DSB 8.9.2022, GZ 2022-0.560.569',
    });
    expect(result.structuredContent).toMatchObject({
      found: false,
      kind: 'case_number',
      guidance: expect.stringContaining('2022-0.560.569'),
    });
    expect(contentText(result)).toContain('2022-09-07');
    expect(contentText(result)).not.toContain('GZ 2022-0.560.569');
  });

  it('reports the unlabelled number offline for an impossible calendar date', async () => {
    const result = await runToolContract(risLookupCitation, {
      citation: 'DSB 31.2.2026, GZ 2026-0.863.263',
    });
    expect(searchCaseLaw).not.toHaveBeenCalled();
    expect(result.structuredContent).toMatchObject({
      found: false,
      kind: 'case_number',
      guidance: expect.stringContaining("'2026-0.863.263'"),
    });
    expect(contentText(result)).toContain("'2026-0.863.263'");
    expect(contentText(result)).toContain('no such calendar date');
  });

  it.each(['DSB 21.10.2026, GZ', 'DSB 21.10.2026, GZ:'])(
    'rejects bare GZ after a leading date in %s',
    async (citation) => {
      const auto = await runToolContract(risLookupCitation, { citation });
      expect(searchCaseLaw).not.toHaveBeenCalled();
      expect(auto.structuredContent).toMatchObject({ found: false, kind: 'unknown' });
      searchCaseLaw.mockResolvedValue(zeroHits());
      const explicit = await runToolContract(risLookupCitation, {
        citation,
        kind: 'case_number',
      });
      expect(explicit.structuredContent).toMatchObject({ found: false, kind: 'case_number' });
    },
  );

  it.each([
    ['DSB GZ 2026-0.863.263 vom 21.10.2026', '2026-0.863.263', 'dsk'],
    ['GZ 6 Ob 56/21k (22.1.2022)', '6 Ob 56/21k', 'justiz'],
    ['VwGH GZ Ra 2021/03/0328 E VS 27. Juni 2022 RS 3', 'Ra 2021/03/0328', 'vwgh'],
    ['GZ 77/8-DOK/09', '77/8-DOK/09', 'dok'],
  ])(
    'preserves trailing-date, VwGH E/B, and dok GZ form %s',
    async (citation, caseNumber, court) => {
      searchCaseLaw.mockResolvedValue(zeroHits());
      await runToolContract(risLookupCitation, {
        citation,
        ...(court === 'dok' && { court }),
      });
      expect(searchCaseLaw.mock.calls[0]?.[0]).toMatchObject({ caseNumber, court });
    },
  );
});

it('does not accept a different filed year for a spaced abbreviation (#153)', async () => {
  searchLegislation.mockResolvedValueOnce(zeroHits()).mockResolvedValueOnce(
    pageRefiled('search-brkons-gvg-section-5.json', {
      abbreviation: 'PB-ZV\u00a02018',
      sectionLabel: '§ 1',
    }),
  );
  const result = await runToolContract(risLookupCitation, {
    citation: 'PB ZV 2019 §1',
    in_force_as_of: '2026-12-16',
  });
  expect(result.structuredContent).toMatchObject({ found: false });
  expect(contentText(result)).toContain('No document for PB ZV 2019');
});

it.each(['PB ZV 2018 §1', 'PB-ZV 2018 §1', 'PB ZV §1'])(
  'preserves the filed year without warning for %s (#153)',
  async (citation) => {
    searchLegislation.mockResolvedValue(
      pageRefiled('search-brkons-gvg-section-5.json', {
        abbreviation: 'PB-ZV\u00a02018',
        sectionLabel: '§ 1',
      }),
    );
    const result = await runToolContract(risLookupCitation, { citation });
    expect(result.structuredContent).toMatchObject({
      found: true,
      record: { abbreviation: 'PB-ZV\u00a02018' },
      resolution_note: expect.not.stringContaining('RIS files'),
    });
    expect(contentText(result)).not.toContain('RIS files');
  },
);

it.each([
  ['DSB-D123.768/0004-DSB/2019', 'dsk'],
  ['120.667/8-DSK/99', 'dsk'],
  ['K121.246/0008-DSK/2007', 'dsk'],
  ['K600.074/0002-DVR/2010', 'dsk'],
  ['DSB-D122.321/0006-DSB-2015', 'dsk'],
  ['DSB-D178.599/0003-DSB 2014', 'dsk'],
  ['GBK I/722/16', 'gbk'],
  ['GZ 2026-0.863.263', 'dsk'],
  ['DSB GZ: 2026-0.863.263', 'dsk'],
  ['GZ. DSB 2026-0.863.263', 'dsk'],
])('routes %s without a hint (#163)', async (citation, court) => {
  searchCaseLaw.mockResolvedValue(zeroHits());
  const result = await runToolContract(risLookupCitation, { citation });
  const caseNumber = citation.includes('GZ') ? '2026-0.863.263' : citation;
  expect(searchCaseLaw.mock.calls[0]?.[0]).toMatchObject({ caseNumber, court });
  expect(result.structuredContent).toMatchObject({
    kind: 'case_number',
    guidance: expect.stringContaining(caseNumber),
  });
  expect(contentText(result)).toContain(caseNumber);
});

describe('risLookupCitation — federal title and abbreviation ranking (#150, #151)', () => {
  const source = 'search-brkons-passg-section-14.json';
  const law = (abbreviation: string | undefined, shortTitle: string, sectionLabel = '§ 1') =>
    pageRefiled(source, { abbreviation, shortTitle, sectionLabel }).hits;

  async function resolve(citation: string, ...groups: (readonly RisHit[])[]) {
    const hits = groups.flat();
    searchLegislation.mockResolvedValueOnce({ ...page(source), hits, total: hits.length });
    const result = await runToolContract(risLookupCitation, {
      citation,
      in_force_as_of: '2026-12-16',
    });
    expectSameOnBothSurfaces(result);
    return result.structuredContent;
  }

  it.each([
    'Immissionsschutzgesetz-Luft',
    'Immissionsschutzgesetz – Luft',
    'Immissionsschutzgesetz - Luft',
    'Immissionsschutzgesetz – LUFT',
    'Weingesetz – Kontrollverordnung',
    'Weingesetz – KONTROLLVERORDNUNG',
  ])('searches and ranks the whole title %s', async (title) => {
    const filed = title.startsWith('Wein') ? title : 'Immissionsschutzgesetz – Luft';
    const result = await resolve(
      `${title} §1`,
      law(undefined, `Aktionsplan zum ${filed}`),
      law(undefined, filed),
    );
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({ title });
    expect(result).toMatchObject({
      record: { short_title: filed },
      resolution_note: expect.stringContaining(`title "${title}"`),
    });
  });

  it.each([
    ['IG L', 'IG-L'],
    ['B VG', 'B-VG'],
    ['UVP G', 'UVP-G 2000'],
    ['BFA VG 2014', 'BFA-VG'],
  ])('recognizes %s with a filed hyphen', async (title, filed) => {
    if (title.endsWith('2014')) searchLegislation.mockResolvedValueOnce(zeroHits());
    const result = await resolve(
      `${title} §1`,
      law('Other', 'Another law'),
      law(filed, 'Target', '§ 1a'),
      law(filed, 'Target'),
    );
    expect(result).toMatchObject({
      record: { short_title: 'Target', section_label: '§ 1' },
      resolution_note: expect.not.stringContaining('RIS files'),
    });
    if (title.endsWith('2014'))
      expect(result).toMatchObject({
        resolution_note: expect.stringContaining('the year was dropped'),
      });
  });

  it.each(['stag', 'Stag'])('reads a recased short form %s in one search', async (tail) => {
    await resolve(
      `StaatsanwaltschaftsG - ${tail} §35`,
      law('StAG', 'Staatsanwaltschaftsgesetz', '§ 35'),
    );
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({ title: tail });
    expect(searchLegislation).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['Allg bürgerliches Gesetzbuch', 'abgb'],
    ['Österreichisches Strafgesetzbuch', 'stgb'],
    ['Erneuerbaren-Ausbau-Gesetz', 'eag'],
    ['Umweltverträglichkeitsprüfungsgesetz', 'uvp-g'],
  ])('reads the recased abbreviation in %s - %s', async (title, tail) => {
    await resolve(`${title} - ${tail} §1`, law(tail.toUpperCase(), title));
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({ title: tail });
    expect(searchLegislation).toHaveBeenCalledTimes(1);
  });

  it('retains a hyphenated subject after a spaced dash', async () => {
    const title = 'IG-L – Abgasklassen-Kennzeichnungsverordnung';
    await resolve(`${title} §1`, law('AbgKlassV', title));
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({ title });
  });

  it('keeps the gazette date guard on a spaced yearless retry', async () => {
    searchLegislation.mockResolvedValueOnce(zeroHits());
    const result = await resolve('BFA VG 2005 §1', law('BFA-VG', 'Target'));
    expect(result).toMatchObject({ found: false });
  });

  it.each([true, false])('literal spelling wins with the literal first: %s', async (first) => {
    const literal = law('IG L', 'Literal');
    const dashed = law('IG-L', 'Immissionsschutzgesetz – Luft');
    const result = await resolve('IG L §1', ...(first ? [literal, dashed] : [dashed, literal]));
    expect(result).toMatchObject({ record: { short_title: 'Literal' } });
  });
});

describe('risLookupCitation — citations that already resolve keep resolving (#48)', () => {
  /*
   * Each row is a real RIS page captured 2026-10-17 for that citation's routed search. RIS
   * already lists the cited document first on every one of them, so the ranking must leave
   * every pick where it is: the prefixed-only label (DSG "Art. 2 § 6"), the abbreviation plus
   * year (KFG "KFG 1967"), the exact label against its lettered neighbours (KSchG "§ 5" ahead
   * of § 5a–5d), an Artikel, a state law, and a court whose page carries no Rechtssätze.
   */
  const NORMS: ReadonlyArray<[Record<string, unknown>, string, string]> = [
    [{ citation: '§ 6 DSG' }, 'search-brkons-dsg-section-6.json', 'NOR40195902'],
    [{ citation: '§ 1 KFG' }, 'search-brkons-kfg-section-1.json', 'NOR40277066'],
    [{ citation: '§ 5 KSchG' }, 'search-brkons-kschg-section-5.json', 'NOR12031487'],
    [{ citation: 'Art 10 B-VG' }, 'search-brkons-bvg-article-10.json', 'NOR40211941'],
    [
      { citation: '§ 1 BO für Wien', state: 'wien' },
      'search-lrkons-bo-wien-section-1.json',
      'LWI40016426',
    ],
  ];

  it.each(NORMS)('%o resolves to the first RIS hit of %s, %s', async (input, name, expected) => {
    const result = await resolveAgainst(searchLegislation, name, input);
    expect(result.found).toBe(true);
    expect(documentNumberOf(result)).toBe(expected);
  });

  it('keeps the label of a prefixed-only match — DSG § 6 is filed as "Art. 2 § 6"', async () => {
    const result = await resolveAgainst(searchLegislation, 'search-brkons-dsg-section-6.json', {
      citation: '§ 6 DSG',
    });
    expect(result.record).toMatchObject({ abbreviation: 'DSG', section_label: 'Art. 2 § 6' });
  });

  it('resolves a BVwG Geschäftszahl to its one decision text', async () => {
    const result = await resolveAgainst(searchCaseLaw, 'search-bvwg-w213-2337298-1.json', {
      citation: 'W213 2337298-1',
    });
    expect(result.found).toBe(true);
    expect(documentNumberOf(result)).toBe('BVWGT_20261014_W213_2337298_1_00');
    expect(result.alternatives_count).toBeUndefined();
  });

  it('resolves a part-cited BGBl number to its one entry', async () => {
    const result = await resolveAgainst(searchGazette, 'search-bgblauth-50-2025-part1.json', {
      citation: 'BGBl. I Nr. 50/2025',
    });
    expect(searchGazette.mock.calls[0]?.[0]).toEqual({
      application: 'BgblAuth',
      number: '50/2025',
      part: 'part1',
    });
    expect(result.found).toBe(true);
    expect(documentNumberOf(result)).toBe('BGBLA_2025_I_50');
  });

  it('resolves a partless pre-1997 BGBl number — that era runs one series', async () => {
    const result = await resolveAgainst(searchGazette, 'search-bgblpdf-194-1961.json', {
      citation: 'BGBl. Nr. 194/1961',
    });
    expect(searchGazette.mock.calls[0]?.[0]).toEqual({
      application: 'BgblPdf',
      number: '194/1961',
    });
    expect(result.found).toBe(true);
    expect(documentNumberOf(result)).toBe('1961_194_0');
  });

  it('resolves a VwGH decision whose text RIS already lists first', async () => {
    const result = await resolveAgainst(searchCaseLaw, 'search-vwgh-ra-2025-07-0289-both.json', {
      citation: 'Ra 2025/07/0289',
    });
    expect(documentNumberOf(result)).toBe('JWT_2025070289_20260921L00');
    expect(result.alternatives_count).toBe(4);
  });

  it('resolves a VfSlg number to the decision text RIS already lists first', async () => {
    const result = await resolveAgainst(searchCaseLaw, 'search-vfgh-vfslg-19632-both.json', {
      citation: 'VfSlg 19.632/2012',
    });
    expect(documentNumberOf(result)).toBe('JFT_09879686_11U00466_2_00');
    expect(result.alternatives_count).toBe(1);
  });
});

describe('risLookupCitation — a norm citation picks the cited law, not the first title match (#48)', () => {
  it('"§ 1 UGB" resolves to the Unternehmensgesetzbuch § 1, hit 3 of 7 on the RIS page', async () => {
    const result = await resolveAgainst(searchLegislation, 'search-brkons-ugb-section-1.json', {
      citation: '§ 1 UGB',
    });
    const today = todayInAustria();
    expect(result.found).toBe(true);
    expect(documentNumberOf(result)).toBe('NOR40069773');
    expect(result.record).toMatchObject({ abbreviation: 'UGB', section_label: '§ 1' });
    // Every other hit still counts as an alternative — the field's meaning does not change.
    expect(result.alternatives_count).toBe(6);
    expect(result.resolution_note).toBe(
      `Resolved via ris_search_legislation (BrKons) — title "UGB", § 1, in force ${today}. 6 more matched — list them with ris_search_legislation title: "UGB", section_from: "1", section_to: "1", section_type: Paragraph, in_force_as_of: "${today}".`,
    );
    const text = (risLookupCitation.format!(result)[0] as { type: 'text'; text: string }).text;
    expect(text).toContain('**document_number**: NOR40069773');
    expect(text).toContain('**alternatives_count**: 6');
  });

  it('"§ 2 EStG" resolves to the EStG 1988 § 2 — the cited abbreviation plus a year', async () => {
    const result = await resolveAgainst(searchLegislation, 'search-brkons-estg-section-2.json', {
      citation: '§ 2 EStG',
    });
    expect(documentNumberOf(result)).toBe('NOR40246516');
    expect(result.record).toMatchObject({ abbreviation: 'EStG 1988' });
    expect(result.alternatives_count).toBe(6);
  });

  it('compares abbreviations case-insensitively with whitespace collapsed', async () => {
    const lower = await resolveAgainst(searchLegislation, 'search-brkons-ugb-section-1.json', {
      citation: '§ 1 ugb',
    });
    expect(documentNumberOf(lower)).toBe('NOR40069773');
    searchLegislation.mockReset();
    const spaced = await resolveAgainst(searchLegislation, 'search-brkons-estg-section-2.json', {
      citation: '§ 2 EStG  1988',
    });
    expect(documentNumberOf(spaced)).toBe('NOR40246516');
  });

  it('ranks the exact abbreviation ahead of the abbreviation plus a year', async () => {
    // Derived from the EStG capture: a copy of the EStG 1988 § 2 hit re-labelled with the bare
    // abbreviation, placed last — it has to win over the year-suffixed hit RIS listed earlier.
    const base = page('search-brkons-estg-section-2.json');
    const year = base.hits[1]!;
    const exact = {
      ...year,
      documentNumber: 'NOR_EXACT',
      metadata: { ...year.metadata, abbreviation: 'EStG' },
    } as typeof year;
    searchLegislation.mockResolvedValue({ ...base, hits: [...base.hits, exact] });
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const result = await risLookupCitation.handler(
      risLookupCitation.input.parse({ citation: '§ 2 EStG' }),
      ctx,
    );
    expect(documentNumberOf(result)).toBe('NOR_EXACT');
  });

  it('within one abbreviation rank, an exact section label beats a prefixed one', async () => {
    // The UGB capture reordered so the four "Art. N § 1" hits come before the plain "§ 1".
    const base = page('search-brkons-ugb-section-1.json');
    const [first, second, plain, ...prefixed] = base.hits;
    searchLegislation.mockResolvedValue({
      ...base,
      hits: [first!, second!, ...prefixed, plain!],
    });
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const result = await risLookupCitation.handler(
      risLookupCitation.input.parse({ citation: '§ 1 UGB' }),
      ctx,
    );
    expect(documentNumberOf(result)).toBe('NOR40069773');
  });

  it('applies no label preference to a bare abbreviation — the first hit of the cited law wins', async () => {
    const base = page('search-brkons-ugb-section-1.json');
    const [first, second, plain, ...prefixed] = base.hits;
    searchLegislation.mockResolvedValue({
      ...base,
      hits: [first!, second!, ...prefixed, plain!],
    });
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const result = await risLookupCitation.handler(
      risLookupCitation.input.parse({ citation: 'UGB' }),
      ctx,
    );
    expect(documentNumberOf(result)).toBe(prefixed[0]!.documentNumber);
    expect(documentNumberOf(result)).not.toBe(first!.documentNumber);
  });

  it('keeps RIS order on a page where no hit carries an abbreviation', async () => {
    // The EStG capture without its one abbreviated hit: six Verordnungen, none with Abkuerzung.
    const base = page('search-brkons-estg-section-2.json');
    const hits = base.hits.filter((hit) => hit.documentNumber !== 'NOR40246516');
    expect(hits.every((hit) => !('abbreviation' in hit.metadata))).toBe(true);
    searchLegislation.mockResolvedValue({ ...base, hits, total: hits.length });
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const result = await risLookupCitation.handler(
      risLookupCitation.input.parse({ citation: '§ 2 EStG' }),
      ctx,
    );
    expect(documentNumberOf(result)).toBe('NOR40069297');
    expect(result.alternatives_count).toBe(5);
  });

  it('keeps RIS order when no abbreviation on the page is the cited one', async () => {
    const result = await resolveAgainst(
      searchLegislation,
      'search-brkons-praemien-section-2.json',
      { citation: '§ 2 Prämienbegünstigte' },
    );
    expect(documentNumberOf(result)).toBe('NOR40046402');
    expect(result.alternatives_count).toBe(2);
  });

  /*
   * A cite carrying a year RIS's abbreviation omits (#78). The AlVG capture is the first four of
   * 102 hits for title "AlVG 1977" (2026-10-24): a regulation without an abbreviation and the AZV
   * ahead of the Arbeitslosenversicherungsgesetz 1977, which RIS files as "AlVG".
   */
  const ALVG = 'NOR40198908';

  it.each(['AlVG 1977', 'AlVG 1977;', 'alvg 1977', 'AlVG  1977 §0'])(
    '"%s" resolves to the AlVG, hit 3 of 102 — the cited abbreviation without its year',
    async (citation) => {
      const result = await resolveAgainst(searchLegislation, 'search-brkons-alvg-1977.json', {
        citation,
        in_force_as_of: '2026-10-24',
      });
      expect(documentNumberOf(result)).toBe(ALVG);
      expect(result.record).toMatchObject({
        abbreviation: 'AlVG',
        short_title: 'Arbeitslosenversicherungsgesetz 1977',
      });
      expect(result.alternatives_count).toBe(101);
    },
  );

  it('a year-stripped resolution reaches both surfaces, the over-cap total named', async () => {
    searchLegislation.mockResolvedValue(page('search-brkons-alvg-1977.json'));
    const result = await runToolContract(risLookupCitation, {
      citation: 'AlVG 1977',
      in_force_as_of: '2026-10-24',
    });
    const structured = result.structuredContent as {
      record: { document_number: string };
      resolution_note: string;
    };
    expect(structured.record.document_number).toBe(ALVG);
    expect(structured.resolution_note).toBe(
      'Resolved via ris_search_legislation (BrKons) — title "AlVG 1977", in force 2026-10-24. 101 more matched — list them with ris_search_legislation title: "AlVG 1977", in_force_as_of: "2026-10-24".',
    );
    expect(contentText(result)).toContain(`**document_number**: ${ALVG}`);
    expect(contentText(result)).toContain(`**resolution_note**: ${structured.resolution_note}`);
  });

  it('within the year-stripped rank, an exact section label beats a prefixed one', async () => {
    // The AlVG capture with its "Art. 1 § 1" hit copied, re-labelled "§ 1", and placed last.
    const base = page('search-brkons-alvg-1977.json');
    const prefixed = base.hits[3]!;
    const exact = {
      ...prefixed,
      documentNumber: 'NOR_EXACT_LABEL',
      metadata: { ...prefixed.metadata, sectionLabel: '§ 1' },
    } as typeof prefixed;
    searchLegislation.mockResolvedValue({ ...base, hits: [...base.hits, exact] });
    const result = await lookup({ citation: 'AlVG 1977 §1' });
    expect(documentNumberOf(result)).toBe('NOR_EXACT_LABEL');
  });

  /*
   * Each derived from a capture: [case, cite, page, the labels of a re-labelled copy of the page's
   * own hit, the expected pick]. The re-labelled hit would win if the year were stripped without
   * its checks.
   */
  const YEAR_BOUNDARIES: ReadonlyArray<
    [string, string, string, { abbreviation: string; shortTitle: string }, string]
  > = [
    [
      'an exact abbreviation still beats the cited one without its year',
      '§ 2 EStG 1988',
      'search-brkons-estg-section-2.json',
      { abbreviation: 'EStG', shortTitle: 'Einkommensteuergesetz 1988' },
      'NOR40246516',
    ],
    [
      'a law without the year in its short title is not pulled to it — an older TKG for "TKG 2021"',
      'TKG 2021 §5',
      'search-brkons-estg-section-2.json',
      { abbreviation: 'TKG', shortTitle: 'Telekommunikationsgesetz 2003' },
      'NOR40069297',
    ],
    [
      'a law with the year in its short title is pulled to it',
      'TKG 2021 §5',
      'search-brkons-estg-section-2.json',
      { abbreviation: 'TKG', shortTitle: 'Telekommunikationsgesetz 2021' },
      'NOR_RELABELLED',
    ],
    [
      'a short title with the non-breaking space RIS writes before the year is pulled to it',
      'TKG 2021 §5',
      'search-brkons-estg-section-2.json',
      { abbreviation: 'TKG', shortTitle: 'Telekommunikationsgesetz 2021' },
      'NOR_RELABELLED',
    ],
  ];

  it.each(YEAR_BOUNDARIES)('%s', async (_case, citation, name, labels, expected) => {
    const base = page(name);
    const template = base.hits.find((hit) => hit.documentNumber === 'NOR40246516')!;
    const relabelled = {
      ...template,
      documentNumber: 'NOR_RELABELLED',
      metadata: { ...template.metadata, ...labels },
    } as typeof template;
    // RIS order: the page's first hit, then the re-labelled one, then the rest.
    const [first, ...rest] = base.hits;
    searchLegislation.mockResolvedValue({ ...base, hits: [first!, relabelled, ...rest] });
    const result = await lookup({ citation });
    expect(documentNumberOf(result)).toBe(expected);
  });

  it.each([
    // No hit carries the base abbreviation: RIS order stands.
    [
      'AlVG 1977 on a page without the AlVG',
      'AlVG 1977',
      (hit: RisHit) => !hit.documentNumber.startsWith('NOR40'),
    ],
    // Not a trailing four-digit year: nothing is stripped.
    ['a five-digit number', 'AlVG 19770', () => true],
    ['a three-digit number', 'AlVG 977', () => true],
  ] as const)('%s keeps RIS order', async (_case, citation, keep) => {
    const base = page('search-brkons-alvg-1977.json');
    const hits = base.hits.filter(keep);
    searchLegislation.mockResolvedValue({ ...base, hits });
    const result = await lookup({ citation });
    expect(documentNumberOf(result)).toBe('NOR11009083');
  });

  it('advertises the year-stripped rank on the tool and in citation_formats', () => {
    const norm = RIS_CITATION_FORMATS.find((format) => format.kind === 'norm')!;
    for (const surface of [risLookupCitation.description, norm.resolvesVia]) {
      expect(surface).toContain('("AlVG 1977" → AlVG)');
    }
  });

  it('a year cite with no hit misses with the plain guidance', async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    const result = await lookup({ citation: 'AlVG 1977', in_force_as_of: '2026-10-24' });
    expect(result).toEqual({
      found: false,
      kind: 'norm',
      guidance:
        "No document for AlVG 1977 in force on 2026-10-24. If the provision existed at another time, retry ris_search_legislation with title: 'AlVG 1977', include_all_versions: true. If the abbreviation is uncertain, search ris_search_legislation title: 'AlVG 1977*'. State law resolves only with an explicit state hint.",
    });
  });

  it('asks RIS for a 100-hit page, so a bare abbreviation ranks past the first 20 titles', async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    await risLookupCitation.handler(risLookupCitation.input.parse({ citation: 'UGB' }), ctx);
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({ pageSize: 100 });
  });
});

/*
 * A cite ending in a year RIS's title omits matches nothing (#80), so the lookup searches once
 * more without the year. It takes a hit only when that hit's abbreviation is the cited one without
 * the year and the law's original gazette (StammnormBgblnummer) is no later than the cited year,
 * and only for a year no later than the in-force date's. Each second page is a capture of the
 * yearless search in force 2026-10-25; the first page is the zero-hit search the year cite gets.
 */
describe('risLookupCitation — a year RIS’s title omits is dropped after a zero-hit search (#80)', () => {
  const AS_OF = '2026-10-25';

  /** The norm miss guidance for a § cite, naming the cite as written. */
  const normMiss = (abbreviation: string, section: string, date = AS_OF) =>
    `No document for ${abbreviation} § ${section} in force on ${date}. If the provision existed at another time, retry ris_search_legislation with title: '${abbreviation}', section_from/to: '${section}', section_type: 'Paragraph', include_all_versions: true. If the abbreviation is uncertain, search ris_search_legislation title: '${abbreviation}*'. State law resolves only with an explicit state hint.`;

  /** The params of every legislation search sent, in order. */
  const sentParams = () => searchLegislation.mock.calls.map(([params]) => params as object);

  /** [cite, cited abbreviation, yearless title, second page, expected pick]. */
  const RESOLVES: ReadonlyArray<[string, string, string, string, string]> = [
    ['VwGVG 2014 §28', 'VwGVG 2014', 'VwGVG', 'search-brkons-vwgvg-section-28.json', 'NOR40196850'],
    [
      'BFA-VG 2014 §21',
      'BFA-VG 2014',
      'BFA-VG',
      'search-brkons-bfa-vg-section-21.json',
      'NOR40278192',
    ],
    ['GSpG 1989 §2', 'GSpG 1989', 'GSpG', 'search-brkons-gspg-section-2.json', 'NOR40217893'],
    [
      'AußStrG 2005 §43',
      'AußStrG 2005',
      'AußStrG',
      'search-brkons-ausstrg-section-43.json',
      'NOR40046671',
    ],
    ['BWG 1993 §70', 'BWG 1993', 'BWG', 'search-brkons-bwg-section-70.json', 'NOR40263581'],
    ['DSG 2000 §1', 'DSG 2000', 'DSG', 'search-brkons-dsg-section-1.json', 'NOR40139563'],
    ['ORF-G 2001', 'ORF-G 2001', 'ORF-G', 'search-brkons-orf-g.json', 'NOR30001521'],
  ];

  it.each(RESOLVES)(
    '"%s" resolves through a second search without the year',
    async (citation, cited, yearless, name, expected) => {
      searchLegislation.mockResolvedValueOnce(zeroHits()).mockResolvedValueOnce(page(name));
      const result = await lookup({ citation, in_force_as_of: AS_OF });

      expect(searchLegislation).toHaveBeenCalledTimes(2);
      const [first, second] = sentParams();
      expect(first).toMatchObject({ inForceAsOf: AS_OF, title: cited });
      expect(second).toEqual({ ...first, title: yearless });
      expect(documentNumberOf(result)).toBe(expected);
      expect(result.record).toMatchObject({ abbreviation: yearless });
    },
  );

  it('puts the exact § label ahead of the lettered ones on the second page too', async () => {
    const bwg = page('search-brkons-bwg-section-70.json');
    searchLegislation
      .mockResolvedValueOnce(zeroHits())
      .mockResolvedValueOnce({ ...bwg, hits: [...bwg.hits].reverse() });
    const result = await lookup({ citation: 'BWG 1993 §70', in_force_as_of: AS_OF });
    expect(documentNumberOf(result)).toBe('NOR40263581');
    expect(result.record).toMatchObject({ section_label: '§ 70' });
  });

  it('names the dropped year in resolution_note on both surfaces', async () => {
    searchLegislation
      .mockResolvedValueOnce(zeroHits())
      .mockResolvedValueOnce(page('search-brkons-vwgvg-section-28.json'));
    const result = await runToolContract(risLookupCitation, {
      citation: 'VwGVG 2014 §28',
      in_force_as_of: AS_OF,
    });
    const note =
      'Resolved via ris_search_legislation (BrKons) — title "VwGVG", § 28, in force 2026-10-25. Title "VwGVG 2014" matched nothing, so the year was dropped.';
    expect(result.structuredContent).toMatchObject({ found: true, resolution_note: note });
    expect(result.structuredContent).not.toHaveProperty('alternatives_count');
    expect(contentText(result)).toContain(`**resolution_note**: ${note}\n`);
  });

  it('lists the alternatives with the title that matched', async () => {
    searchLegislation
      .mockResolvedValueOnce(zeroHits())
      .mockResolvedValueOnce(page('search-brkons-bwg-section-70.json'));
    const result = await lookup({ citation: 'BWG 1993 §70', in_force_as_of: AS_OF });
    expect(result.alternatives_count).toBe(4);
    expect(result.resolution_note).toBe(
      'Resolved via ris_search_legislation (BrKons) — title "BWG", § 70, in force 2026-10-25. Title "BWG 1993" matched nothing, so the year was dropped. 4 more matched — list them with ris_search_legislation title: "BWG", section_from: "70", section_to: "70", section_type: Paragraph, in_force_as_of: "2026-10-25".',
    );
  });

  it('still names the other cites of a comma-joined entry', async () => {
    searchLegislation
      .mockResolvedValueOnce(zeroHits())
      .mockResolvedValueOnce(page('search-brkons-vwgvg-section-28.json'));
    const result = await lookup({ citation: 'VwGVG 2014 §28, §29', in_force_as_of: AS_OF });
    expect(result.resolution_note).toBe(
      'Resolved via ris_search_legislation (BrKons) — title "VwGVG", § 28, in force 2026-10-25. Title "VwGVG 2014" matched nothing, so the year was dropped. The entry also cites VwGVG 2014 §29 — look it up as its own citation.',
    );
  });

  /*
   * The second search runs and returns a different law: re-promulgated after the cited year
   * (AVG and VStG 1991, Stammnorm 51/1991 and 52/1991), or filed under the abbreviation plus
   * another year (TKG 2021 beside the TKG-DSVO; WEG 2002, AsylG 2005, UStG 1994, GewO 1994).
   */
  const OTHER_LAWS: ReadonlyArray<[string, string, string, string]> = [
    ['AVG 1950 §1', 'AVG 1950', '1', 'search-brkons-avg-section-1.json'],
    ['VStG 1950 §1', 'VStG 1950', '1', 'search-brkons-vstg-section-1.json'],
    ['TKG 2003 §5', 'TKG 2003', '5', 'search-brkons-tkg-section-5.json'],
    ['WEG 1975 §1', 'WEG 1975', '1', 'search-brkons-weg-section-1.json'],
    ['AsylG 1997 §1', 'AsylG 1997', '1', 'search-brkons-asylg-section-1.json'],
    ['UStG 1972 §1', 'UStG 1972', '1', 'search-brkons-ustg-section-1.json'],
    ['GewO 1973 §1', 'GewO 1973', '1', 'search-brkons-gewo-section-1.json'],
  ];

  it.each(OTHER_LAWS)(
    '"%s" takes nothing from the second search and misses under the cited form',
    async (citation, cited, section, name) => {
      searchLegislation.mockResolvedValueOnce(zeroHits()).mockResolvedValueOnce(page(name));
      const result = await lookup({ citation, in_force_as_of: AS_OF });
      expect(searchLegislation).toHaveBeenCalledTimes(2);
      expect(result).toEqual({ found: false, kind: 'norm', guidance: normMiss(cited, section) });
    },
  );

  it('takes no hit filed under the abbreviation plus another year, whatever its gazette', async () => {
    // Derived from the "TKG 2003 §5" second page: both hits' original gazettes moved before
    // 2003, so only the abbreviation check keeps the TKG 2021 and the TKG-DSVO out.
    const tkg = page('search-brkons-tkg-section-5.json');
    const predated = tkg.hits.map((hit) =>
      hit.metadata.controller === 'Bundesrecht'
        ? { ...hit, metadata: { ...hit.metadata, originalGazetteNumber: '1/2000' } }
        : hit,
    );
    searchLegislation
      .mockResolvedValueOnce(zeroHits())
      .mockResolvedValueOnce({ ...tkg, hits: predated });
    const result = await lookup({ citation: 'TKG 2003 §5', in_force_as_of: AS_OF });
    expect(searchLegislation).toHaveBeenCalledTimes(2);
    expect(result).toEqual({ found: false, kind: 'norm', guidance: normMiss('TKG 2003', '5') });
  });

  it('does not search again for a cited year later than the in-force date', async () => {
    // A second search would return the DSG 1978 — abbreviation exactly "DSG", Stammnorm
    // 565/1978, both no later than 2000 — a different law than the DSG 2000 cited.
    searchLegislation
      .mockResolvedValueOnce(zeroHits())
      .mockResolvedValueOnce(page('search-brkons-dsg-section-1-as-of-1995.json'));
    const result = await lookup({ citation: 'DSG 2000 §1', in_force_as_of: '1995-01-01' });
    expect(searchLegislation).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      found: false,
      kind: 'norm',
      guidance: normMiss('DSG 2000', '1', '1995-01-01'),
    });
  });

  it('never takes a hit that carries no original gazette number', async () => {
    const vwgvg = page('search-brkons-vwgvg-section-28.json');
    const hit = vwgvg.hits[0]!;
    if (hit.metadata.controller !== 'Bundesrecht')
      throw new Error('unreachable — a BrKons capture');
    const unstamped = { ...hit, metadata: { ...hit.metadata, originalGazetteNumber: undefined } };
    searchLegislation
      .mockResolvedValueOnce(zeroHits())
      .mockResolvedValueOnce({ ...vwgvg, hits: [unstamped] });
    const result = await lookup({ citation: 'VwGVG 2014 §28', in_force_as_of: AS_OF });
    expect(searchLegislation).toHaveBeenCalledTimes(2);
    expect(result).toEqual({ found: false, kind: 'norm', guidance: normMiss('VwGVG 2014', '28') });
  });

  it('does not retry a search the request builder rejected', async () => {
    searchLegislation.mockRejectedValueOnce(
      validationError('sortBy has no confirmed RIS mapping.', {}),
    );
    const result = await lookup({ citation: 'VwGVG 2014 §28', in_force_as_of: AS_OF });
    expect(searchLegislation).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      found: false,
      kind: 'norm',
      guidance:
        "The legislation filter was rejected. Whether it matches a document is unknown. If the provision existed at another time, retry ris_search_legislation with title: 'VwGVG 2014', section_from/to: '28', section_type: 'Paragraph', include_all_versions: true. If the abbreviation is uncertain, search ris_search_legislation title: 'VwGVG 2014*'. State law resolves only with an explicit state hint.",
    });
  });

  it('does not retry a zero-hit cite that ends in no year', async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    const result = await lookup({ citation: 'VwGVG §28', in_force_as_of: AS_OF });
    expect(searchLegislation).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ found: false, kind: 'norm', guidance: normMiss('VwGVG', '28') });
  });

  it.each([
    ['AlVG 1977', 'search-brkons-alvg-1977.json', 'NOR40198908'],
    ['§ 2 EStG 1988', 'search-brkons-estg-section-2.json', 'NOR40246516'],
    ['TKG 2021 §5', 'search-brkons-tkg-section-5.json', 'NOR40238463'],
    ['VwGVG §28', 'search-brkons-vwgvg-section-28.json', 'NOR40196850'],
  ])(
    '"%s", which matches today, sends the one request it sends today',
    async (citation, name, expected) => {
      searchLegislation.mockResolvedValue(page(name));
      const result = await lookup({ citation, in_force_as_of: AS_OF });
      expect(searchLegislation).toHaveBeenCalledTimes(1);
      expect(documentNumberOf(result)).toBe(expected);
      expect(result.resolution_note).not.toContain('the year was dropped');
    },
  );

  it('advertises the yearless second search and its guard on the tool', () => {
    expect(risLookupCitation.description).toContain(
      'a cite whose year matches nothing ("VwGVG 2014 §28") is searched once more without it, taking only the law filed under the cited abbreviation without that year and first promulgated no later than it ("VwGVG 2014" → VwGVG, not "AVG 1950" → the AVG of 1991), for a year no later than in_force_as_of’s',
    );
  });

  it('surfaces a deadline on the second search as upstream_timeout', async () => {
    searchLegislation.mockResolvedValueOnce(zeroHits()).mockRejectedValueOnce(
      timeout('RisService.search:Bundesrecht exceeded its retry deadline.', {
        reason: 'retry_deadline_exceeded',
      }),
    );
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const err = await captureError(
      risLookupCitation.handler(
        risLookupCitation.input.parse({ citation: 'VwGVG 2014 §28', in_force_as_of: AS_OF }),
        ctx,
      ),
    );
    expect(searchLegislation).toHaveBeenCalledTimes(2);
    expect(err.code).toBe(JsonRpcErrorCode.Timeout);
    expect(err.data).toMatchObject({ reason: 'upstream_timeout', retryable: true });
  });
});

describe('risLookupCitation — a shortened law title is searched once more spelled out (#141)', () => {
  const AS_OF = '2026-12-15';

  /** The params of every legislation search sent, in order. */
  const sentParams = () => searchLegislation.mock.calls.map(([params]) => params as object);

  /** Answer every search before the last of `misses + 1` with zero hits, the last with `answer`. */
  function answerAfter(misses: number, answer: RisSearchResult): void {
    for (let i = 0; i < misses; i += 1) searchLegislation.mockResolvedValueOnce(zeroHits());
    searchLegislation.mockResolvedValueOnce(answer);
  }

  const section = (number: string) => ({
    inForceAsOf: AS_OF,
    pageSize: 100,
    sectionFrom: number,
    sectionTo: number,
    sectionType: 'Paragraph',
  });
  const federal = (title: string, number: string) => ({
    application: 'BrKons',
    title,
    ...section(number),
  });
  const stateLaw = (state: string, title: string, number: string) => ({
    application: 'LrKons',
    state,
    title,
    ...section(number),
  });

  it.each([
    [
      'GesundheitstelematikG 2012 §24b',
      [
        federal('GesundheitstelematikG 2012', '24b'),
        federal('GesundheitstelematikG', '24b'),
        federal('Gesundheitstelematikgesetz', '24b'),
      ],
      'search-brkons-gesundheitstelematikgesetz-section-24b.json',
      'NOR40264270',
    ],
    [
      // RIS answers § 2 with § 2a too.
      'Wirtschaftliche Eigentümer RegisterG §2',
      [
        federal('Wirtschaftliche Eigentümer RegisterG', '2'),
        federal('Wirtschaftliche Eigentümer Registergesetz', '2'),
      ],
      'search-brkons-registergesetz-section-2.json',
      'NOR40254708',
    ],
    [
      'PrivatstiftungsG §17',
      [federal('PrivatstiftungsG', '17'), federal('Privatstiftungsgesetz', '17')],
      'search-brkons-privatstiftungsgesetz-section-17.json',
      'NOR12037023',
    ],
    [
      // Beside three "Art. n § 1" rows and the Notariatsordnung 1945.
      'NotariatsO §1',
      [federal('NotariatsO', '1'), federal('Notariatsordnung', '1')],
      'search-brkons-notariatsordnung-section-1.json',
      'NOR40132265',
    ],
    [
      'Krnt JagdG 2000 §61',
      [
        federal('Krnt JagdG 2000', '61'),
        federal('Krnt JagdG', '61'),
        stateLaw('kaernten', 'JagdG ODER Jagdgesetz', '61'),
      ],
      'search-lrkons-jagdgesetz-kaernten-section-61.json',
      'LKT40012045',
    ],
    [
      'Tir RaumOG §2',
      [federal('Tir RaumOG', '2'), stateLaw('tirol', 'RaumOG ODER Raumordnungsgesetz', '2')],
      'search-lrkons-raumordnungsgesetz-tirol-section-2.json',
      'LTI40051480',
    ],
  ])('"%s" resolves after the searches it sends today', async (citation, searches, name, hit) => {
    answerAfter(searches.length - 1, page(name));
    const result = await lookup({ citation, in_force_as_of: AS_OF });
    expect(sentParams()).toEqual(searches);
    expect(documentNumberOf(result)).toBe(hit);
  });

  it('picks the exact label and the closest year whatever the order RIS lists them in', async () => {
    const notariat = page('search-brkons-notariatsordnung-section-1.json');
    answerAfter(1, { ...notariat, hits: [...notariat.hits].reverse() });
    const result = await lookup({ citation: 'NotariatsO §1', in_force_as_of: AS_OF });
    expect(documentNumberOf(result)).toBe('NOR40132265');
  });

  it('names the title searched and what the name was read as, on both surfaces', async () => {
    answerAfter(2, page('search-brkons-gesundheitstelematikgesetz-section-24b.json'));
    const result = await runToolContract(risLookupCitation, {
      citation: 'GesundheitstelematikG 2012 §24b',
      in_force_as_of: AS_OF,
    });
    expect(result.structuredContent).toMatchObject({
      found: true,
      resolution_note:
        'Resolved via ris_search_legislation (BrKons) — title "Gesundheitstelematikgesetz", § 24b, in force 2026-12-15. Title "GesundheitstelematikG 2012" matched nothing, so it was read as "Gesundheitstelematikgesetz 2012".',
    });
    expectSameOnBothSurfaces(result);
  });

  it('names the state a marker selects, and lists the alternatives in its law', async () => {
    answerAfter(2, page('search-lrkons-jagdgesetz-kaernten-section-61.json'));
    const result = await runToolContract(risLookupCitation, {
      citation: 'Krnt JagdG 2000 §61',
      in_force_as_of: AS_OF,
      include_decisions: true,
    });
    expect(result.structuredContent).toMatchObject({
      alternatives_count: 5,
      record: { application: 'LrKons', document_number: 'LKT40012045' },
      resolution_note:
        'Resolved via ris_search_legislation (LrKons) — title "JagdG ODER Jagdgesetz", § 61, in force 2026-12-15. Title "Krnt JagdG 2000" matched nothing, so it was read as "Jagdgesetz 2000" in the law of Kärnten. 5 more matched — list them with ris_search_legislation title: "JagdG ODER Jagdgesetz", section_from: "61", section_to: "61", section_type: Paragraph, in_force_as_of: "2026-12-15", scope: kaernten.',
    });
    expectSameOnBothSurfaces(result);
  });

  it.each([
    ['tirol', ' The cite names Kärnten, so state tirol was not applied.'],
    ['kaernten', ''],
  ])('a marker outranks state: %s in the spelled-out search alone', async (state, overridden) => {
    answerAfter(2, page('search-lrkons-jagdgesetz-kaernten-section-61.json'));
    const result = await lookup({ citation: 'Krnt JagdG 2000 §61', in_force_as_of: AS_OF, state });
    expect(sentParams()).toEqual([
      stateLaw(state, 'Krnt JagdG 2000', '61'),
      stateLaw(state, 'Krnt JagdG', '61'),
      stateLaw('kaernten', 'JagdG ODER Jagdgesetz', '61'),
    ]);
    expect(documentNumberOf(result)).toBe('LKT40012045');
    expect(result.resolution_note).toContain(
      `read as "Jagdgesetz 2000" in the law of Kärnten.${overridden} 5 more matched`,
    );
  });

  it('a name without a marker is searched in the state of the hint', async () => {
    answerAfter(2, page('search-lrkons-jagdgesetz-kaernten-section-61.json'));
    const result = await lookup({
      citation: 'JagdG 2000 §61',
      in_force_as_of: AS_OF,
      state: 'kaernten',
    });
    expect(sentParams().at(-1)).toEqual(stateLaw('kaernten', 'JagdG ODER Jagdgesetz', '61'));
    expect(documentNumberOf(result)).toBe('LKT40012045');
    expect(result.resolution_note).toContain('so it was read as "Jagdgesetz 2000". 5 more matched');
  });

  it('keeps the version note and the other cites of the entry', async () => {
    answerAfter(1, page('search-brkons-privatstiftungsgesetz-section-17.json'));
    const result = await lookup({
      citation: 'PrivatstiftungsG §17 idF BGBl I 2001/98, §24',
      in_force_as_of: AS_OF,
    });
    expect(result.resolution_note).toBe(
      'Resolved via ris_search_legislation (BrKons) — title "Privatstiftungsgesetz", § 17, in force 2026-12-15. Title "PrivatstiftungsG" matched nothing, so it was read as "Privatstiftungsgesetz". The version the cite names was not applied: this is the text in force 2026-12-15. To read that version, pass in_force_as_of a date it was in force. The entry also cites PrivatstiftungsG §24 — look it up as its own citation.',
    );
  });

  /** The miss guidance after a spelled-out search: what it read, then both recipes. */
  const miss = (cite: string, also: string, retry: string, wildcard: string, end: string) =>
    `No document for ${cite} in force on 2026-12-15. It was also searched as ${also} If the provision existed at another time, retry ris_search_legislation with ${retry}, include_all_versions: true. If the abbreviation is uncertain, search ris_search_legislation ${wildcard}.${end}`;
  const FEDERAL_END = ' State law resolves only with an explicit state hint.';

  it.each([
    [
      'AufenthaltsG §6',
      2,
      'search-brkons-aufenthaltsgesetz-section-6.json',
      miss(
        'AufenthaltsG § 6',
        '"Aufenthaltsgesetz".',
        "title: 'AufenthaltsG ODER Aufenthaltsgesetz', section_from/to: '6', section_type: 'Paragraph'",
        "title: 'AufenthaltsG ODER Aufenthaltsgesetz*'",
        FEDERAL_END,
      ),
    ],
    [
      'TelekommunikationsG 2003 §107',
      3,
      'search-brkons-telekommunikationsgesetz-section-107.json',
      miss(
        'TelekommunikationsG 2003 § 107',
        '"Telekommunikationsgesetz 2003".',
        "title: 'TelekommunikationsG 2003 ODER Telekommunikationsgesetz 2003', section_from/to: '107', section_type: 'Paragraph'",
        "title: 'TelekommunikationsG ODER Telekommunikationsgesetz*'",
        FEDERAL_END,
      ),
    ],
    [
      'Tir RaumOG 2011 §2',
      3,
      'search-lrkons-raumordnungsgesetz-tirol-section-2.json',
      miss(
        'Tir RaumOG 2011 § 2',
        '"Raumordnungsgesetz 2011" in the law of Tirol.',
        "title: 'RaumOG 2011 ODER Raumordnungsgesetz 2011', section_from/to: '2', section_type: 'Paragraph', scope: 'tirol'",
        "title: 'RaumOG ODER Raumordnungsgesetz*', scope: 'tirol'",
        '',
      ),
    ],
    [
      'PrivatstiftungsG §99',
      2,
      'search-zero-hits.json',
      miss(
        'PrivatstiftungsG § 99',
        '"Privatstiftungsgesetz".',
        "title: 'PrivatstiftungsG ODER Privatstiftungsgesetz', section_from/to: '99', section_type: 'Paragraph'",
        "title: 'PrivatstiftungsG ODER Privatstiftungsgesetz*'",
        FEDERAL_END,
      ),
    ],
  ])('"%s" takes no other law and misses after %i searches', async (citation, sent, name, text) => {
    answerAfter(sent - 1, page(name));
    const result = await runToolContract(risLookupCitation, { citation, in_force_as_of: AS_OF });
    expect(searchLegislation).toHaveBeenCalledTimes(sent);
    expect(result.structuredContent).toEqual({ found: false, guidance: text, kind: 'norm' });
    expectSameOnBothSurfaces(result);
  });

  it('takes no neighbouring section when the cited one is missing', async () => {
    const register = page('search-brkons-registergesetz-section-2.json');
    answerAfter(1, { ...register, hits: register.hits.slice(1) }); // § 2a alone
    const result = await lookup({
      citation: 'Wirtschaftliche Eigentümer RegisterG §2',
      in_force_as_of: AS_OF,
    });
    expect(result.found).toBe(false);
  });

  it('says when the page it compared was not the whole match', async () => {
    const residence = page('search-brkons-aufenthaltsgesetz-section-6.json');
    answerAfter(1, { ...residence, total: 125 });
    const result = await lookup({ citation: 'AufenthaltsG', in_force_as_of: AS_OF });
    expect(result.guidance).toContain(
      'It was also searched as "Aufenthaltsgesetz". Only the first 2 of its 125 matches were compared, so the law may be among the rest. If the provision',
    );
  });

  it.each([
    // Nothing to spell out, or a gazette number after the name.
    ['NÖ ROG 2014 §1', 2],
    ['2. COVID-19-BasismaßnahmenV BGBl II 86/2022 §3', 1],
  ])('"%s" misses without another search', async (citation, sent) => {
    searchLegislation.mockResolvedValue(zeroHits());
    const result = await lookup({ citation, in_force_as_of: AS_OF, kind: 'norm' });
    expect(searchLegislation).toHaveBeenCalledTimes(sent);
    expect(result.guidance).not.toContain('also searched');
  });

  it.each([
    ['legislation', 0],
    ['spelled-out title', 1],
  ])('names the rejected %s filter', async (filter, misses) => {
    for (let i = 0; i < misses; i += 1) searchLegislation.mockResolvedValueOnce(zeroHits());
    searchLegislation.mockRejectedValueOnce(validationError('RIS rejected the title.', {}));
    const result = await lookup({ citation: 'PrivatstiftungsG §17', in_force_as_of: AS_OF });
    expect(searchLegislation).toHaveBeenCalledTimes(misses + 1);
    expect(result.guidance).toBe(
      `The ${filter} filter was rejected. Whether it matches a document is unknown. If the provision existed at another time, retry ris_search_legislation with title: 'PrivatstiftungsG', section_from/to: '17', section_type: 'Paragraph', include_all_versions: true. If the abbreviation is uncertain, search ris_search_legislation title: 'PrivatstiftungsG*'. State law resolves only with an explicit state hint.`,
    );
  });

  it('surfaces an outage on the spelled-out search as upstream_error', async () => {
    searchLegislation
      .mockResolvedValueOnce(zeroHits())
      .mockRejectedValueOnce(serviceUnavailable('RIS is down.', {}));
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const err = await captureError(
      risLookupCitation.handler(
        risLookupCitation.input.parse({ citation: 'PrivatstiftungsG §17' }),
        ctx,
      ),
    );
    expect(err.data).toMatchObject({ reason: 'upstream_error', retryable: true });
  });

  it('advertises the spelled-out search, its guard, and the marker', () => {
    expect(risLookupCitation.description).toContain(
      'a law name the courts shorten that still matches nothing ("PrivatstiftungsG §17", "NotariatsO", "SchwerarbeitsV") is searched once more under its full title (Privatstiftungsgesetz), taking only the cited provision of the law that title or, in state law, that abbreviation names, its year agreeing with a cited one',
    );
    expect(risLookupCitation.description).toContain('"Krnt JagdG 2000"');
    expect(risLookupCitation.input.shape.state.description).toContain('"Krnt JagdG 2000"');
  });
});

/*
 * `Titel` matches anywhere in a title, and `Abschnitt.Von`/`.Bis` answer § 62 with § 62a, so a
 * federal page can hold only another law or only another section (#144). Such a hit is never
 * returned: the yearless (#80) and spelled-out (#141) searches run as they do after an empty page,
 * and a miss names what RIS matched. Each page is a capture of the search in force 2026-12-15.
 */
describe('risLookupCitation — a hit whose record shows another law or section is not the cited one (#144)', () => {
  const AS_OF = '2026-12-15';
  /** § 14 and § 14a of the PassG-DV: the only records title "PassG" matches. */
  const PASSG = 'search-brkons-passg-section-14.json';
  /** § 14 of the Passgesetz 1992, filed without an abbreviation, ahead of the same two. */
  const PASSGESETZ = 'search-brkons-passgesetz-section-14.json';
  /** § 62a and § 62b of the ApoG, whose § 62 is not in force. */
  const APOG = 'search-brkons-apog-section-62.json';
  const GVG = 'search-brkons-gvg-section-5.json';

  const sentTitles = () =>
    searchLegislation.mock.calls.map(([params]) => (params as { title: string }).title);

  /** The miss guidance: what RIS matched, then the two recipes. */
  const miss = (cite: string, title: string, section: string, matched: string) =>
    `No document for ${cite} in force on ${AS_OF}.${matched} If the provision existed at another time, retry ris_search_legislation with title: '${title}', section_from/to: '${section}', section_type: 'Paragraph', include_all_versions: true. If the abbreviation is uncertain, search ris_search_legislation title: '${title}*'. State law resolves only with an explicit state hint.`;

  it.each([
    [
      'PassG §14',
      [page(PASSG), page(PASSGESETZ)],
      ['PassG', 'Passgesetz'],
      'Title "PassG" matched another law (PassG-DV), so it was read as "Passgesetz".',
    ],
    [
      'PassG 1992 §14',
      [zeroHits(), page(PASSG), page(PASSGESETZ)],
      ['PassG 1992', 'PassG', 'Passgesetz'],
      'Title "PassG 1992" matched nothing and "PassG" matched another law (PassG-DV), so it was read as "Passgesetz 1992".',
    ],
  ])(
    '"%s" resolves to the Passgesetz 1992, not to the regulation implementing it',
    async (citation, pages, titles, phrase) => {
      for (const answer of pages) searchLegislation.mockResolvedValueOnce(answer);
      const result = await runToolContract(risLookupCitation, { citation, in_force_as_of: AS_OF });
      expect(sentTitles()).toEqual(titles);
      expect(result.structuredContent).toMatchObject({
        alternatives_count: 2,
        found: true,
        record: { document_number: 'NOR40235253', short_title: 'Passgesetz 1992' },
        resolution_note: `Resolved via ris_search_legislation (BrKons) — title "Passgesetz", § 14, in force 2026-12-15. ${phrase} 2 more matched — list them with ris_search_legislation title: "Passgesetz", section_from: "14", section_to: "14", section_type: Paragraph, in_force_as_of: "2026-12-15".`,
      });
      expectSameOnBothSurfaces(result);
    },
  );

  it('a bare abbreviation reads past the other law too', async () => {
    searchLegislation.mockResolvedValueOnce(page(PASSG)).mockResolvedValueOnce(page(PASSGESETZ));
    const result = await lookup({ citation: 'PassG', in_force_as_of: AS_OF });
    expect(sentTitles()).toEqual(['PassG', 'Passgesetz']);
    expect(documentNumberOf(result)).toBe('NOR40235253');
  });

  it('drops the year after a search that matched only another law', async () => {
    searchLegislation
      .mockResolvedValueOnce(
        pageRefiled(PASSG, {
          abbreviation: 'VwGVG-DV 2014',
          shortTitle: 'Verwaltungsgerichtsverfahrensgesetz-Durchführungsverordnung 2014',
        }),
      )
      .mockResolvedValueOnce(page('search-brkons-vwgvg-section-28.json'));
    const result = await lookup({ citation: 'VwGVG 2014 §28', in_force_as_of: AS_OF });
    expect(sentTitles()).toEqual(['VwGVG 2014', 'VwGVG']);
    expect(documentNumberOf(result)).toBe('NOR40196850');
    expect(result.resolution_note).toContain(
      ' Title "VwGVG 2014" matched another law (VwGVG-DV 2014), so the year was dropped.',
    );
  });

  it.each([
    // The law is the cited one, so no further search can find the section.
    [
      'ApoG §62',
      [page(APOG)],
      miss(
        'ApoG § 62',
        'ApoG',
        '62',
        ' RIS matched other sections (ApoG § 62a and ApoG § 62b), not the provision cited.',
      ),
    ],
    [
      'Apothekengesetz §62',
      [page(APOG)],
      miss(
        'Apothekengesetz § 62',
        'Apothekengesetz',
        '62',
        ' RIS matched other sections (ApoG § 62a and ApoG § 62b), not the provision cited.',
      ),
    ],
    [
      'ApoG 1907 §62',
      [zeroHits(), page(APOG)],
      miss(
        'ApoG 1907 § 62',
        'ApoG 1907',
        '62',
        ' RIS matched other sections (ApoG § 62a and ApoG § 62b), not the provision cited.',
      ),
    ],
    // An abbreviation in capitals spells nothing out.
    [
      'FSG §14',
      [
        pageRefiled(PASSG, {
          abbreviation: 'FSG-GV',
          shortTitle: 'Führerscheingesetz-Gesundheitsverordnung',
        }),
      ],
      miss('FSG § 14', 'FSG', '14', ' RIS matched another law (FSG-GV), not the provision cited.'),
    ],
    // A law without an abbreviation goes by its title.
    [
      'TSG §14',
      [pageRefiled(PASSG, { abbreviation: undefined, shortTitle: 'TSG-Werttarif-VO' })],
      miss(
        'TSG § 14',
        'TSG',
        '14',
        ' RIS matched another law (TSG-Werttarif-VO), not the provision cited.',
      ),
    ],
    // A law the record leaves open, at another section.
    [
      'GVG §5',
      [pageRefiled(GVG, { sectionLabel: '§ 5a' })],
      miss(
        'GVG § 5',
        'GVG',
        '5',
        ' RIS matched another section (GVG-B 2005 § 5a), not the provision cited.',
      ),
    ],
  ])('"%s" misses and names what RIS matched', async (citation, pages, guidance) => {
    for (const answer of pages) searchLegislation.mockResolvedValueOnce(answer);
    const result = await runToolContract(risLookupCitation, { citation, in_force_as_of: AS_OF });
    expect(searchLegislation).toHaveBeenCalledTimes(pages.length);
    expect(result.structuredContent).toEqual({ found: false, guidance, kind: 'norm' });
    expectSameOnBothSurfaces(result);
  });

  it('names each law and section once after the spelled-out search misses too', async () => {
    const regulation = page(PASSGESETZ);
    searchLegislation.mockResolvedValueOnce(page(PASSG)).mockResolvedValueOnce({
      ...regulation,
      hits: regulation.hits.slice(1),
      total: 2,
    });
    const result = await lookup({ citation: 'PassG §14', in_force_as_of: AS_OF });
    expect(result).toEqual({
      found: false,
      guidance:
        "No document for PassG § 14 in force on 2026-12-15. RIS matched another law (PassG-DV), not the provision cited. It was also searched as \"Passgesetz\". If the provision existed at another time, retry ris_search_legislation with title: 'PassG ODER Passgesetz', section_from/to: '14', section_type: 'Paragraph', include_all_versions: true. If the abbreviation is uncertain, search ris_search_legislation title: 'PassG ODER Passgesetz*'. State law resolves only with an explicit state hint.",
      kind: 'norm',
    });
  });

  it('names the neighbouring sections the spelled-out search found', async () => {
    searchLegislation.mockResolvedValueOnce(zeroHits()).mockResolvedValueOnce(page(APOG));
    const result = await lookup({ citation: 'ApothekenG §62', in_force_as_of: AS_OF });
    expect(sentTitles()).toEqual(['ApothekenG', 'Apothekengesetz']);
    expect(result.guidance).toContain(
      'No document for ApothekenG § 62 in force on 2026-12-15. RIS matched other sections (ApoG § 62a and ApoG § 62b), not the provision cited. It was also searched as "Apothekengesetz".',
    );
  });

  it('says when the page it read was not the whole match', async () => {
    searchLegislation.mockResolvedValueOnce({
      ...pageRefiled(PASSG, { abbreviation: 'FSG-GV', shortTitle: 'Führerscheingesetz-GV' }),
      total: 130,
    });
    const result = await lookup({ citation: 'FSG', in_force_as_of: AS_OF });
    expect(result.guidance).toContain(
      'RIS matched another law (FSG-GV), not the law cited. Only the first 2 of its 130 matches were compared, so the law may be among the rest. If the provision',
    );
  });

  it('"VVG, §2" picks the VVG among the laws that end in its name, as "VVG §2" does', async () => {
    for (const citation of ['VVG §2', 'VVG, §2']) {
      searchLegislation.mockReset();
      searchLegislation.mockResolvedValueOnce(page('search-brkons-vvg-section-2.json'));
      const result = await lookup({ citation, in_force_as_of: AS_OF });
      expect(documentNumberOf(result)).toBe('NOR40132455');
      expect(result.resolution_note).not.toContain('RIS files the law');
    }
  });

  it.each([
    [
      'GVG §5',
      page(GVG),
      'NOR40278155',
      ' RIS files the law returned under "GVG-B 2005", not "GVG": check that it is the law cited.',
    ],
    // The year of the cite is not part of the name compared.
    [
      'GVG 2005 §5',
      page(GVG),
      'NOR40278155',
      ' RIS files the law returned under "GVG-B 2005", not "GVG 2005": check that it is the law cited.',
    ],
    [
      'Grundversorgung §5',
      pageRefiled(GVG, { abbreviation: undefined }),
      'NOR40278155',
      ' RIS files the law returned under "Grundversorgungsgesetz – Bund 2005", not "Grundversorgung": check that it is the law cited.',
    ],
  ])('"%s" names what RIS files a looser match under', async (citation, answer, hit, phrase) => {
    searchLegislation.mockResolvedValueOnce(answer);
    const result = await runToolContract(risLookupCitation, { citation, in_force_as_of: AS_OF });
    expect(searchLegislation).toHaveBeenCalledTimes(1);
    const { record, resolution_note } = result.structuredContent as {
      record: { document_number: string };
      resolution_note: string;
    };
    expect(record.document_number).toBe(hit);
    expect(resolution_note).toMatch(/in force 2026-12-15\. RIS files the law returned under/);
    expect(resolution_note.endsWith(phrase)).toBe(true);
    expectSameOnBothSurfaces(result);
  });

  it.each([
    ['Passgesetz §14', PASSGESETZ, 'NOR40235253'],
    ['Aufenthaltsgesetz §6', 'search-brkons-aufenthaltsgesetz-section-6.json', undefined],
    ['UGB §1', 'search-brkons-ugb-section-1.json', 'NOR40069773'],
  ])('"%s" keeps the hit it resolves to, without a note', async (citation, name, hit) => {
    searchLegislation.mockResolvedValueOnce(page(name));
    const result = await lookup({ citation, in_force_as_of: AS_OF });
    expect(searchLegislation).toHaveBeenCalledTimes(1);
    expect(documentNumberOf(result)).toBe(hit ?? page(name).hits[0]!.documentNumber);
    expect(result.resolution_note).not.toContain('RIS files the law');
    expect(result.resolution_note).not.toContain('another law');
  });

  // A cite that gives the law's name and its abbreviation carries what RIS files it under.
  it.each([
    ['Gewerbeordnung 1994 (GewO) §1', page('search-brkons-gewo-section-1.json')],
    ['Gewerbeordnung GewO 1994 §1', page('search-brkons-gewo-section-1.json')],
    ['AVG 1991, §1', page('search-brkons-avg-section-1.json')],
    [
      'Immissionsschutzgesetz-Luft (IG-L) §5',
      pageRefiled(GVG, { abbreviation: 'IG-L', shortTitle: 'Immissionsschutzgesetz – Luft' }),
    ],
  ])('"%s" needs no note on what RIS files the law under', async (citation, answer) => {
    searchLegislation.mockResolvedValueOnce(answer);
    const result = await lookup({ citation, in_force_as_of: AS_OF });
    expect(documentNumberOf(result)).toBe(answer.hits[0]!.documentNumber);
    expect(result.resolution_note).not.toContain('RIS files the law');
  });

  it('an abbreviation in the cite that is not the one RIS files still gets the note', async () => {
    searchLegislation.mockResolvedValueOnce(page(GVG));
    const result = await lookup({
      citation: 'Grundversorgungsgesetz (GVG) §5',
      in_force_as_of: AS_OF,
    });
    expect(result.resolution_note).toContain(
      ' RIS files the law returned under "GVG-B 2005", not "Grundversorgungsgesetz (GVG)": check that it is the law cited.',
    );
  });

  it('leaves state law as it was: a looser match, another section, and a compound all resolve', async () => {
    const BAUG = 'search-lrkons-baug-steiermark-section-5.json';
    for (const answer of [
      page(BAUG),
      pageRefiled(BAUG, { sectionLabel: '§ 5a' }),
      pageRefiled(BAUG, {
        abbreviation: 'BauG-DV',
        shortTitle: 'Baugesetz-Durchführungsverordnung',
      }),
    ]) {
      searchLegislation.mockReset();
      searchLegislation.mockResolvedValueOnce(answer);
      const result = await lookup({
        citation: 'BauG §5',
        in_force_as_of: AS_OF,
        state: 'steiermark',
      });
      expect(searchLegislation).toHaveBeenCalledTimes(1);
      expect(documentNumberOf(result)).toBe('LST40001048');
      expect(result.resolution_note).toBe(
        'Resolved via ris_search_legislation (LrKons) — title "BauG", § 5, in force 2026-12-15.',
      );
    }
  });

  it('surfaces an outage on the search that reads past another law', async () => {
    searchLegislation
      .mockResolvedValueOnce(page(PASSG))
      .mockRejectedValueOnce(serviceUnavailable('RIS is down.', {}));
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const err = await captureError(
      risLookupCitation.handler(risLookupCitation.input.parse({ citation: 'PassG §14' }), ctx),
    );
    expect(err.data).toMatchObject({ reason: 'upstream_error', retryable: true });
  });

  it('keeps the guidance naming the other law when the request builder rejects the next search', async () => {
    searchLegislation
      .mockResolvedValueOnce(page(PASSG))
      .mockRejectedValueOnce(validationError('RIS rejected the title.', {}));
    const result = await lookup({ citation: 'PassG §14', in_force_as_of: AS_OF });
    expect(result).toEqual({
      found: false,
      guidance:
        "The spelled-out title filter was rejected. Whether it matches a document is unknown. RIS matched another law (PassG-DV), not the provision cited. If the provision existed at another time, retry ris_search_legislation with title: 'PassG', section_from/to: '14', section_type: 'Paragraph', include_all_versions: true. If the abbreviation is uncertain, search ris_search_legislation title: 'PassG*'. State law resolves only with an explicit state hint.",
      kind: 'norm',
    });
  });

  it('advertises the rule', () => {
    expect(risLookupCitation.description).toContain(
      'a federal hit whose record names another act ("PassG-DV" for "PassG §14") or a lettered section beside the cited one ("§ 62a" for "ApoG §62") is never returned — past another law the two searches above still run — and a miss names what RIS matched, while a looser federal match is returned with the name RIS files it under in resolution_note ("GVG-B 2005" for "GVG")',
    );
  });
});

/*
 * Every search one lookup chains runs under a single search budget measured from its first
 * request (#85): the case-number probe of two courts, the LGBl. → Lgbl fallback (#27), and the
 * norm route's yearless (#80) and spelled-out (#141) retries.
 */
describe('risLookupCitation — the searches one lookup chains share one budget (#85)', () => {
  type SearchMethod = 'searchCaseLaw' | 'searchGazette' | 'searchLegislation';
  const SEARCHES = { searchCaseLaw, searchGazette, searchLegislation };

  /**
   * Route `method` through the real service under a stubbed fetch. Request i (1-based) answers
   * `answers[i - 1]` — a fixture name — after `delayMs`; a request past the list never answers
   * until its signal aborts. Returns the fetch stub.
   */
  async function realSearch(method: SearchMethod, answers: readonly string[], delayMs: number) {
    const actual = await vi.importActual<typeof import('@/services/ris/ris-service.js')>(
      '@/services/ris/ris-service.js',
    );
    const realService = new actual.RisService('ris-austria-mcp-server/test');
    let requests = 0;
    const fetchMock = vi.fn(
      (_url: unknown, init: { signal?: AbortSignal }) =>
        new Promise<Response>((resolve, reject) => {
          const answer = answers[requests];
          requests += 1;
          const timer =
            answer === undefined
              ? undefined
              : setTimeout(() => {
                  resolve(new Response(JSON.stringify(fixture(answer))));
                }, delayMs);
          init.signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(init.signal?.reason as Error);
          });
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    SEARCHES[method].mockImplementation((params, ctx, budget) =>
      realService[method](params, ctx, budget),
    );
    return fetchMock;
  }

  /** Run `input` through the contract on fake time; resolve with the result and its settle time. */
  async function settle(input: { citation: string; state?: string }) {
    const t0 = Date.now();
    let settledAfterMs = Number.NaN;
    const pending = runToolContract(risLookupCitation, input).then((result) => {
      settledAfterMs = Date.now() - t0;
      return result;
    });
    await vi.advanceTimersByTimeAsync(120_000);
    return { result: await pending, settledAfterMs };
  }

  /*
   * The first search answers, empty, 39 s in — inside its own 40 s attempt timeout and the 48 s
   * budget — and the second never answers. On the shared budget the second gets the 9 s left, so
   * the call settles at 48 s; a fresh budget would carry it to 87 s.
   */
  it.each([
    [
      'the two-court case-number probe',
      'searchCaseLaw',
      { citation: '2025-0.934.677' },
      'Judikatur',
    ],
    [
      'the LGBl. → Lgbl fallback',
      'searchGazette',
      { citation: 'LGBl. Nr. 158/2013', state: 'tirol' },
      'Landesrecht',
    ],
    ['the yearless norm retry', 'searchLegislation', { citation: 'VwGVG 2014 §28' }, 'Bundesrecht'],
    [
      'the spelled-out norm retry',
      'searchLegislation',
      { citation: 'PrivatstiftungsG §17' },
      'Bundesrecht',
    ],
  ] as const)(
    '%s settles inside one budget, as upstream_timeout on both surfaces',
    async (_route, method, input, controller) => {
      try {
        const fetchMock = await realSearch(method, ['search-zero-hits.json'], 39_000);
        vi.useFakeTimers();
        const { result, settledAfterMs } = await settle(input);

        const message = `RisService.search:${controller} exceeded its 9000ms retry deadline after 1 attempt.`;
        const hint =
          'RIS did not answer in time — retry the same citation shortly, or pass kind plus a court or state hint so fewer routes are tried.';
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(settledAfterMs).toBe(48_000);
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toStrictEqual({
          error: {
            code: JsonRpcErrorCode.Timeout,
            data: { reason: 'upstream_timeout', recovery: { hint }, retryable: true },
            message,
          },
        });
        expect(contentText(result)).toBe(
          `Error: ${message}\n\nRecovery: ${hint}\n\n(reason upstream_timeout · retryable)`,
        );
      } finally {
        vi.useRealTimers();
        vi.unstubAllGlobals();
      }
    },
  );

  it('gives each lookup a budget of its own: two 30 s lookups in a row both resolve', async () => {
    // On one budget across calls, the second lookup would find it spent and fail unsent.
    try {
      const answer = 'search-brkons-dsg-section-6.json';
      const fetchMock = await realSearch('searchLegislation', [answer, answer], 30_000);
      vi.useFakeTimers();
      const first = await settle({ citation: '§ 6 DSG' });
      const second = await settle({ citation: '§ 6 DSG' });

      expect(fetchMock).toHaveBeenCalledTimes(2);
      for (const { result, settledAfterMs } of [first, second]) {
        expect(result.isError).not.toBe(true);
        expect(result.structuredContent).toMatchObject({ found: true, kind: 'norm' });
        expect(settledAfterMs).toBe(30_000);
      }
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('keeps a caller cancellation during the second court a cancellation', async () => {
    try {
      const fetchMock = await realSearch('searchCaseLaw', ['search-zero-hits.json'], 39_000);
      vi.useFakeTimers();
      const controller = new AbortController();
      const ctx = createMockContext({
        errors: risLookupCitation.errors,
        signal: controller.signal,
      });
      const pending = captureError(
        risLookupCitation.handler(
          risLookupCitation.input.parse({ citation: '2025-0.934.677' }),
          ctx,
        ),
      );
      await vi.advanceTimersByTimeAsync(40_000);
      // The first court has answered; the second court's request is the one in flight.
      expect(fetchMock).toHaveBeenCalledTimes(2);
      controller.abort();
      await vi.advanceTimersByTimeAsync(60_000);
      const err = await pending;

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(err.code).toBe(JsonRpcErrorCode.RequestCancelled);
      expect(err.message).toMatch(/^fetch GET https:\/\/data\.bka\.gv\.at\/\S* was aborted\.$/u);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});

describe('risLookupCitation — a case number picks the decision text, then its own Rechtssatz (#48)', () => {
  it('"6Ob236/23h" resolves to the decision text, hit 2 behind a 1952 Rechtssatz that lists it', async () => {
    const result = await resolveAgainst(searchCaseLaw, 'search-justiz-6ob236-23h-both.json', {
      citation: '6Ob236/23h',
    });
    expect(result.found).toBe(true);
    expect(documentNumberOf(result)).toBe('JJT_20240221_OGH0002_0060OB00236_23H0000_000');
    expect(result.record).toMatchObject({ decision_type: 'Text' });
    expect(result.alternatives_count).toBe(5);
    expect(result.resolution_note).toBe(
      'Resolved via ris_search_case_law (Justiz) — Geschäftszahl "6Ob236/23h". 5 more matched — list them with ris_search_case_law court: justiz, case_number: "6Ob236/23h".',
    );
    const text = (risLookupCitation.format!(result)[0] as { type: 'text'; text: string }).text;
    expect(text).toContain('**document_number**: JJT_20240221_OGH0002_0060OB00236_23H0000_000');
  });

  it('"G 13/2025" resolves to the VfGH decision text, not its Rechtssatz', async () => {
    const result = await resolveAgainst(searchCaseLaw, 'search-vfgh-g13-2025-both.json', {
      citation: 'G 13/2025',
    });
    expect(documentNumberOf(result)).toBe('JFT_20260928_25G00013_00');
  });

  it('ranks the decision text ahead of a Rechtssatz whose first case number is the cite', async () => {
    // 1Ob948/52: the 1952 Rechtssatz leads with 1Ob948/52 and RIS lists it first.
    const result = await resolveAgainst(searchCaseLaw, 'search-justiz-1ob948-52-both.json', {
      citation: '1Ob948/52',
    });
    expect(documentNumberOf(result)).toBe('JJT_19521210_OGH0002_0010OB00948_5200000_000');
  });

  it('with no decision text on the page, picks a Rechtssatz the cited decision leads', async () => {
    // A Rechtssätze-only page (no Dokumenttyp flag): the 1952 Rechtssatz lists 6Ob236/23h
    // among 44 case numbers; the four after it lead with it.
    const result = await resolveAgainst(searchCaseLaw, 'search-justiz-gz-joined.json', {
      citation: '6Ob236/23h',
    });
    expect(documentNumberOf(result)).toBe('JJR_20240221_OGH0002_0060OB00236_23H0000_002');
  });

  it.each([
    ['G8/2026', 'JFR_20260625_26G00008_01'],
    ['G155/2025', 'JFR_20260317_25G00155_01'],
    ['E3811/2025', 'JFR_20260701_25E03811_01'],
    ['E3811/2025 ua', 'JFR_20260701_25E03811_01'],
  ])(
    'compares "%s" without its trailing ua or parenthesized suffix',
    async (citation, expected) => {
      const result = await resolveAgainst(searchCaseLaw, 'search-vfgh-gz-joined.json', {
        citation,
        court: 'vfgh',
      });
      expect(documentNumberOf(result)).toBe(expected);
    },
  );

  it('compares without whitespace or case', async () => {
    const result = await resolveAgainst(searchCaseLaw, 'search-justiz-6ob236-23h-both.json', {
      citation: '6 ob 236/23H',
      court: 'justiz',
    });
    expect(documentNumberOf(result)).toBe('JJT_20240221_OGH0002_0060OB00236_23H0000_000');
  });

  it('a decision text matches on any of its case numbers, not only the first', async () => {
    // Derived from the VfGH capture: the joint G179/2024, V113/2024 hit re-typed as a decision
    // text and listed after an unrelated Rechtssatz.
    const base = page('search-vfgh-gz-joined.json');
    const [joint, other] = base.hits;
    const jointText = {
      ...joint!,
      metadata: { ...joint!.metadata, decisionDocumentType: 'Text' },
    } as typeof joint;
    searchCaseLaw.mockResolvedValue({ ...base, hits: [other!, jointText!] });
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const result = await risLookupCitation.handler(
      risLookupCitation.input.parse({ citation: 'V113/2024', court: 'vfgh' }),
      ctx,
    );
    expect(documentNumberOf(result)).toBe(joint!.documentNumber);
  });

  it('a Rechtssatz that lists the cite after another case number resolves when no other hit carries it', async () => {
    // The joint Rechtssatz leads with G179/2024; V113/2024 is its second case number.
    const base = page('search-vfgh-gz-joined.json');
    const [joint, other] = base.hits;
    searchCaseLaw.mockResolvedValue({ ...base, hits: [other!, joint!] });
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const result = await risLookupCitation.handler(
      risLookupCitation.input.parse({ citation: 'V113/2024', court: 'vfgh' }),
      ctx,
    );
    expect(documentNumberOf(result)).toBe(joint!.documentNumber);
  });

  it('asks RIS for a 100-hit page — a much-cited decision text sits past the first 20', async () => {
    // Measured 2026-10-17: 2Ob1/09z matches 78 documents with its decision text at 57.
    searchCaseLaw.mockResolvedValue(zeroHits());
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    await risLookupCitation.handler(risLookupCitation.input.parse({ citation: '2Ob1/09z' }), ctx);
    expect(searchCaseLaw.mock.calls[0]?.[0]).toEqual({
      caseNumber: '2Ob1/09z',
      court: 'justiz',
      pageSize: 100,
    });
  });

  it('a collection number picks the decision text ahead of a Rechtssatz RIS listed first', async () => {
    // The VfSlg 19.632 capture reversed.
    const base = page('search-vfgh-vfslg-19632-both.json');
    searchCaseLaw.mockResolvedValue({ ...base, hits: [...base.hits].reverse() });
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const result = await risLookupCitation.handler(
      risLookupCitation.input.parse({ citation: 'VfSlg 19.632/2012' }),
      ctx,
    );
    expect(documentNumberOf(result)).toBe('JFT_09879686_11U00466_2_00');
    expect(result.alternatives_count).toBe(1);
  });
});

describe('risLookupCitation — only a document that carries the citation resolves (#136)', () => {
  const NUMBERLESS = (caseNumber: string) =>
    `'${caseNumber}' carries no number, so no court was searched. Geschäftszahl format examples per court: ris_list_reference topic courts. Keyword fallback: ris_search_case_law with query.`;
  const CASE_MISS = (caseNumber: string, courts: string) =>
    `No decision for '${caseNumber}' in ${courts}. Pass court explicitly if known — Geschäftszahl format examples per court: ris_list_reference topic courts. Note Justiz carries selected decisions only. Keyword fallback: ris_search_case_law with query.`;
  // AW 94/06/0004 (B 2 March 1994, RS 1–3), then 94/06/0004 (E 17 February 1994, RS 1).
  const VWGH_94_06_0004 = 'search-vwgh-94-06-0004-both.json';
  const VWGH_2026_03_0027 = 'search-vwgh-2026-03-0027-both.json';
  const VFGH_E3174_2026 = 'search-vfgh-e3174-2026-both.json';

  it.each([
    [{ citation: '!!!', court: 'vfgh' }, '!!!'],
    [{ citation: '!!!', court: 'vfgh', kind: 'case_number' }, '!!!'],
    [{ citation: 'G*', court: 'vfgh', kind: 'case_number' }, 'G*'],
    [{ citation: '', court: 'vfgh' }, ''],
    [{ citation: '...', court: 'vfgh' }, '...'],
    [{ citation: 'VfGH G', kind: 'case_number' }, 'G'],
    // The digits belong to what follows a VwGH number, never to the number.
    [{ citation: '!!! B 23. November 2026', court: 'vwgh' }, '!!!'],
    [{ citation: '!!! RS 3', court: 'vwgh' }, '!!!'],
    [{ citation: '!!!, Rz 31', court: 'vwgh' }, '!!!'],
    [{ citation: 'Ra E 23.11.2026 RS 3', court: 'vwgh' }, 'Ra'],
  ] as const)(
    '%o names no number, so it is answered without a search on both surfaces',
    async (input, read) => {
      searchCaseLaw.mockResolvedValue(page(VWGH_2026_03_0027));
      const result = await runToolContract(risLookupCitation, input);
      expect(searchCaseLaw).not.toHaveBeenCalled();
      expect(result.structuredContent).toEqual({
        found: false,
        kind: 'case_number',
        guidance: NUMBERLESS(read),
      });
      expectSameOnBothSurfaces(result);
    },
  );

  it.each([
    [{ citation: '§ 5 *!!!*' }],
    [{ citation: '§ 5 数据保护法' }],
    [{ citation: 'Art 5 Закон' }],
    [{ citation: '§ 5 1984' }],
    [{ citation: '§ 5 !!! 2014' }],
    [{ citation: '§ 5 *!!!*', state: 'wien' }],
    [{ citation: '§ 5 *!!!*', kind: 'norm' }],
  ] as const)('%o names no law RIS reads, so no title is searched', async (input) => {
    searchLegislation.mockResolvedValue(page('search-brkons-dsg-section-6.json'));
    const result = await runToolContract(risLookupCitation, input);
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(result.structuredContent).toEqual({
      found: false,
      kind: 'norm',
      guidance: UNREADABLE_NORM(input.citation),
    });
    expectSameOnBothSurfaces(result);
  });

  it.each([
    ['§ 5 数据 DSG', '数据 DSG'],
    ['§ 5 2. COVID-19-JuBG', '2. COVID-19-JuBG'],
    ['§ 5 ÄÖÜ', 'ÄÖÜ'],
  ])('"%s" names a law with a Latin letter and is searched', async (citation, title) => {
    searchLegislation.mockResolvedValue(zeroHits());
    await lookup({ citation });
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({ title });
  });

  it.each([
    [
      'a chamber its decisions open with',
      { citation: 'W213', court: 'bvwg' },
      'search-bvwg-w213-2337298-1.json',
      CASE_MISS('W213', 'Bvwg'),
    ],
    [
      'a number no hit carries',
      { citation: 'G 287/2022' },
      'search-vfgh.json',
      CASE_MISS('G 287/2022', 'Vfgh'),
    ],
    [
      'a dated VwGH cite no hit carries, though one was decided that day',
      { citation: 'Ra 2025/03/0021 E 23. November 2026' },
      VWGH_2026_03_0027,
      CASE_MISS('Ra 2025/03/0021', 'Vwgh'),
    ],
  ])('%s is a miss on both surfaces', async (_case, input, name, guidance) => {
    searchCaseLaw.mockResolvedValue(page(name));
    const result = await runToolContract(risLookupCitation, input);
    expect(searchCaseLaw).toHaveBeenCalledTimes(1);
    expect(result.structuredContent).toEqual({ found: false, kind: 'case_number', guidance });
    expectSameOnBothSurfaces(result);
  });

  it('a court whose hits do not carry the number leaves the next candidate court to be tried', async () => {
    searchCaseLaw
      .mockResolvedValueOnce(page('search-dsk-gz-trailing-space.json'))
      .mockResolvedValueOnce(pageCarrying('search-dsk-gz-trailing-space.json', '2025-0.934.677'));
    const resolved = await lookup({ citation: '2025-0.934.677' });
    expect(searchCaseLaw.mock.calls.map(([params]) => params.court)).toEqual(['dsk', 'dok']);
    expect(resolved.resolution_note).toBe(
      'Resolved via ris_search_case_law (Dok) — Geschäftszahl "2025-0.934.677".',
    );

    searchCaseLaw.mockResolvedValue(page('search-dsk-gz-trailing-space.json'));
    expect(await lookup({ citation: '2025-0.934.677' })).toEqual({
      found: false,
      kind: 'case_number',
      guidance: CASE_MISS('2025-0.934.677', 'Dsk, Dok'),
    });
  });

  it.each([
    [{ citation: '2026/03/0027' }, VWGH_2026_03_0027, 'JWT_2026030027_20261123L00'],
    [
      { citation: '2026/03/0027 E 23. November 2026' },
      VWGH_2026_03_0027,
      'JWT_2026030027_20261123L00',
    ],
    // GBK records carry no document type, and UPTS ones are no Judikatur records.
    [
      { citation: 'I/135/14', court: 'gbk' },
      'search-gbk-i-135-14.json',
      'GBK_I_20140207_B_GBK_I_135_14',
    ],
    [
      { citation: '2020-0.239.485/FPÖ/UPTS' },
      'search-upts-2020-0-239-485.json',
      'UPTS_20200415_2020_0_229_212_FPÖ_UPTS_und_2020_0_239_485_FPÖ_UPTS',
    ],
    [
      { citation: '2026-0.074.605/UPTS/Grüne' },
      'search-upts-single.json',
      'UPTS_20260427_2026_0_074_605_UPTS_Grüne',
    ],
  ])('%o resolves on %s, whose record carries it', async (input, name, expected) => {
    searchCaseLaw.mockResolvedValue(page(name));
    const result = await runToolContract(risLookupCitation, input);
    expect(result.structuredContent).toMatchObject({
      found: true,
      record: { document_number: expected },
    });
    expect(readCommonMark(contentText(result))).toContain(
      `⟨strong⟩document_number⟨/strong⟩: ${expected}\n`,
    );
  });

  it.each([
    // RIS lists the AW decision first, and both carry the number.
    ['94/06/0004', 'JWT_1994060004_19940217X00', 5],
    ['AW 94/06/0004', 'JWT_1994060004_19940302A00', 5],
    ['94/06/0004 RS 1', 'JWR_1994060004_19940217X01', undefined],
    ['94/06/0004 E 17. Februar 1994', 'JWT_1994060004_19940217X00', 1],
    // The date and kind name the AW decision, its register word left out.
    ['94/06/0004 B 2. März 1994', 'JWT_1994060004_19940302A00', 3],
    ['94/06/0004 B 2. März 1994 RS 2', 'JWR_1994060004_19940302A02', undefined],
  ])(
    '"%s" resolves to %s, the number as cited ahead of one behind a register word',
    async (citation, expected, alternatives) => {
      const result = await resolveAgainst(searchCaseLaw, VWGH_94_06_0004, { citation });
      expect(documentNumberOf(result)).toBe(expected);
      expect(result.alternatives_count).toBe(alternatives);
    },
  );

  it('an ordinal only the decision behind a register word has is a miss naming the cited one’s', async () => {
    const result = await resolveAgainst(searchCaseLaw, VWGH_94_06_0004, {
      citation: '94/06/0004 RS 2',
    });
    expect(result).toEqual({
      found: false,
      kind: 'case_number',
      guidance:
        'No Rechtssatz RS 2 in VwGH decision \'94/06/0004\' — its Rechtssätze by rechtssatz_ordinal are RS 1. Verify the ordinal against the cite; list them with ris_search_case_law court: vwgh, case_number: "94/06/0004", decision_type: headnote.',
    });
  });

  it('a date no decision of the cited number has names that number’s decisions alone', async () => {
    const own = page(VWGH_2026_03_0027);
    const other = page(VWGH_94_06_0004);
    searchCaseLaw.mockResolvedValue({ ...own, hits: [...other.hits, ...own.hits] });
    const result = await lookup({ citation: 'Ra 2026/03/0027 B 24. November 2026' });
    expect(result.guidance).toBe(
      'No decision for \'Ra 2026/03/0027\' on 2026-11-24 — Geschäftszahl "Ra 2026/03/0027" matched Erkenntnis on 2026-11-23. Verify the date against the cite, or cite \'Ra 2026/03/0027\' alone. All matches: ris_search_case_law court: vwgh, case_number: "Ra 2026/03/0027".',
    );
  });

  it.each([
    ['E3174/2026 ua', 'E3174/2026'],
    ['E3174/2026 u.a.', 'E3174/2026'],
    ['VfGH E 3174/2026 u. a.', 'E 3174/2026'],
    ['E3174/2026 uva', 'E3174/2026'],
    ['E3174/2026.', 'E3174/2026'],
  ])(
    '"%s" searches "%s" and resolves, the note naming the number searched',
    async (citation, caseNumber) => {
      const result = await resolveAgainst(searchCaseLaw, VFGH_E3174_2026, { citation });
      expect(searchCaseLaw.mock.calls[0]?.[0]).toEqual({
        caseNumber,
        court: 'vfgh',
        pageSize: 100,
      });
      expect(documentNumberOf(result)).toBe('JFT_20261201_26E03174_00');
      expect(result.resolution_note).toBe(
        `Resolved via ris_search_case_law (Vfgh) — Geschäftszahl "${caseNumber}".`,
      );
    },
  );

  it.each([
    ['Ra 2026/03/0027 ua', 'Ra 2026/03/0027'],
    ['Ra 2026/03/0027 u.a. E 23. November 2026', 'Ra 2026/03/0027'],
    // A sentence's full stop after the date or the paragraph number.
    ['Ra 2026/03/0027 E 23. November 2026.', 'Ra 2026/03/0027'],
    ['Ra 2026/03/0027 ua, Rz 31.', 'Ra 2026/03/0027'],
  ])('"%s" searches "%s" on vwgh', async (citation, caseNumber) => {
    const result = await resolveAgainst(searchCaseLaw, VWGH_2026_03_0027, { citation });
    expect(searchCaseLaw.mock.calls[0]?.[0]).toMatchObject({ caseNumber, court: 'vwgh' });
    expect(documentNumberOf(result)).toBe('JWT_2026030027_20261123L00');
  });

  it('alternatives_count counts RIS’s matches, as its listing does, hits without the number included', async () => {
    const base = page('search-vfgh-gz-joined.json');
    const result = await resolveAgainst(searchCaseLaw, 'search-vfgh-gz-joined.json', {
      citation: 'E3811/2025',
      court: 'vfgh',
    });
    expect(documentNumberOf(result)).toBe('JFR_20260701_25E03811_01');
    expect(result.alternatives_count).toBe(base.total - 1);
  });

  it.each<[string, (size: number) => string, Record<string, unknown>]>([
    [
      'a whitespace run inside a number a hit carries',
      (n) => `V${' '.repeat(n)}113/2024`,
      { court: 'vfgh' },
    ],
    [
      'a number repeated, a hit carrying it',
      (n) => `V113/2024${', V113/2024'.repeat(Math.floor(n / 11))}`,
      { court: 'vfgh' },
    ],
    [
      'a whitespace run before "ua"',
      (n) => `V113/2024${' '.repeat(n)}u.a.`,
      { court: 'vfgh', kind: 'case_number' },
    ],
    ['a run without a digit', (n) => '!'.repeat(n), { court: 'vfgh' }],
    ['a law name without a letter', (n) => `§ 5 ${'!'.repeat(n)}`, {}],
  ])(
    'stays linear on %s',
    async (_shape, build, hints) => {
      searchCaseLaw.mockResolvedValue(page('search-vfgh-gz-joined.json'));
      await expectLinearResolution(build, hints);
    },
    0,
  );
});

describe('risLookupCitation — a case number with its sheet number is searched once more without it (#145)', () => {
  const VWGH = 'search-vwgh-2026-03-0027-both.json';
  const BVWG = 'search-bvwg-w213-2337298-1.json';

  /** RIS answering one number with a page, every other one with none. */
  function ris(pages: Readonly<Record<string, RisSearchResult>>) {
    searchCaseLaw.mockImplementation(async ({ caseNumber }: { caseNumber: string }) =>
      Object.hasOwn(pages, caseNumber) ? pages[caseNumber] : zeroHits(),
    );
  }
  /** The numbers searched, in order, with the court each went to. */
  const searched = () =>
    searchCaseLaw.mock.calls.map(([{ caseNumber, court }]) => [court, caseNumber]);
  const CASE_MISS = (cited: string, courts: string, retried: string) =>
    `No decision for '${cited}' in ${courts}${retried} Pass court explicitly if known — Geschäftszahl format examples per court: ris_list_reference topic courts. Note Justiz carries selected decisions only. Keyword fallback: ris_search_case_law with query.`;

  it.each([
    [
      { citation: 'Ra 2026/03/0027-5' },
      ['vwgh', 'Ra 2026/03/0027-5', 'Ra 2026/03/0027'],
      VWGH,
      'JWT_2026030027_20261123L00',
      'Resolved via ris_search_case_law (Vwgh) — Geschäftszahl "Ra 2026/03/0027". No decision was found under "Ra 2026/03/0027-5", so the sheet number "-5" was left off. It was not checked: several decisions can share one case number.',
    ],
    [
      { citation: 'W213 2337298-1/5E' },
      ['bvwg', 'W213 2337298-1/5E', 'W213 2337298-1'],
      BVWG,
      'BVWGT_20261014_W213_2337298_1_00',
      'Resolved via ris_search_case_law (Bvwg) — Geschäftszahl "W213 2337298-1". No decision was found under "W213 2337298-1/5E", so the sheet number "/5E" was left off. It was not checked: several decisions can share one case number.',
    ],
    // As the court prints it, and in the hyphenated form RIS finds nothing for.
    [
      { citation: 'BVwG W213-2337298-1/ 5E' },
      ['bvwg', 'W213 2337298-1/ 5E', 'W213 2337298-1'],
      BVWG,
      'BVWGT_20261014_W213_2337298_1_00',
      'Resolved via ris_search_case_law (Bvwg) — Geschäftszahl "W213 2337298-1". No decision was found under "W213-2337298-1/ 5E", so the sheet number "/5E" was left off. It was not checked: several decisions can share one case number.',
    ],
  ] as const)(
    '%o resolves from the second search, the note naming the part left off',
    async (input, [court, asWritten, sheetless], name, expected, note) => {
      ris({ [sheetless]: page(name) });
      const result = await runToolContract(risLookupCitation, input);
      expect(searched()).toEqual([
        [court, asWritten],
        [court, sheetless],
      ]);
      expect(result.structuredContent).toMatchObject({
        found: true,
        kind: 'case_number',
        record: { document_number: expected },
      });
      expect((result.structuredContent as { resolution_note: string }).resolution_note).toContain(
        note,
      );
      expectSameOnBothSurfaces(result);
    },
  );

  it.each([
    ['Ra 2026/03/0027-5 E 23. November 2026', 'JWT_2026030027_20261123L00'],
    ['Ra 2026/03/0027-5, Rz 31', 'JWT_2026030027_20261123L00'],
    ['94/06/0004-5 RS 1', 'JWR_1994060004_19940217X01'],
    ['94/06/0004-5 B 2. März 1994 RS 2', 'JWR_1994060004_19940302A02'],
  ])('"%s" resolves to %s, the part after the number still read', async (citation, expected) => {
    ris({
      '94/06/0004': page('search-vwgh-94-06-0004-both.json'),
      'Ra 2026/03/0027': page(VWGH),
    });
    const result = await lookup({ citation });
    const number = citation.startsWith('Ra') ? 'Ra 2026/03/0027' : '94/06/0004';
    expect(searched()).toEqual([
      ['vwgh', `${number}-5`],
      ['vwgh', number],
    ]);
    expect(documentNumberOf(result)).toBe(expected);
    expect(result.resolution_note).toContain('so the sheet number "-5" was left off.');
  });

  it('leaves the sheet number off each number of a joined cite', async () => {
    ris({
      'G 287/2022, G 288/2022': pageCarrying(
        'search-vfgh-g13-2025-both.json',
        'G287/2022 ua',
        'G288/2022',
      ),
    });
    const result = await lookup({ citation: 'G 287/2022-16, G 288/2022-14' });
    expect(result.found).toBe(true);
    expect(result.resolution_note).toContain(
      'No decision was found under "G 287/2022-16, G 288/2022-14", so the sheet numbers "-16" and "-14" were left off. They were not checked: several decisions can share one case number.',
    );
  });

  it('searches every candidate court as written before any without the sheet number', async () => {
    ris({});
    const result = await lookup({ citation: '2025-0.934.677-3' });
    expect(searched()).toEqual([
      ['dsk', '2025-0.934.677-3'],
      ['dok', '2025-0.934.677-3'],
      ['dsk', '2025-0.934.677'],
      ['dok', '2025-0.934.677'],
    ]);
    expect(result).toEqual({
      found: false,
      kind: 'case_number',
      guidance: CASE_MISS(
        '2025-0.934.677-3',
        'Dsk, Dok',
        ', nor for \'2025-0.934.677\' without the sheet number "-3".',
      ),
    });
  });

  it('searches again when RIS answers the number as written with decisions that do not carry it', async () => {
    const other = page('search-vwgh-94-06-0004-both.json');
    ris({ 'Ra 2026/03/0027-5': other, 'Ra 2026/03/0027': page(VWGH) });
    expect(documentNumberOf(await lookup({ citation: 'Ra 2026/03/0027-5' }))).toBe(
      'JWT_2026030027_20261123L00',
    );
  });

  // The VfGH and the LVwG store the suffix; "2337298-1" is a whole BVwG number.
  it.each([
    [{ citation: 'V45/2025-7' }, 'V45/2025-7', 'search-vfgh-g13-2025-both.json'],
    [{ citation: 'LVwG-2025/49/1817-1' }, 'LVwG-2025/49/1817-1', 'search-lvwg-tirol.json'],
    [{ citation: 'W213 2337298-1' }, 'W213 2337298-1', BVWG],
  ])('%o stored as written resolves from the first search alone', async (input, stored, name) => {
    ris({ [stored]: pageCarrying(name, stored) });
    const result = await lookup(input);
    expect(result.found).toBe(true);
    expect(searchCaseLaw).toHaveBeenCalledTimes(1);
    expect(result.resolution_note).not.toContain('sheet number');
  });

  it.each([
    [{ citation: 'W213 2337298-9' }, "'W213 2337298-9' in Bvwg."],
    [{ citation: 'Ra 2026/03/0027' }, "'Ra 2026/03/0027' in Vwgh."],
  ])('%o carries no sheet number, so its miss is final', async (input, named) => {
    ris({});
    const result = await lookup(input);
    expect(searchCaseLaw).toHaveBeenCalledTimes(1);
    expect(result.guidance).toContain(`No decision for ${named} Pass court explicitly`);
  });

  it('a date or ordinal the number without its sheet does not have names the part left off too', async () => {
    ris({ 'Ra 2026/03/0027': page(VWGH) });
    const dated = await lookup({ citation: 'Ra 2026/03/0027-5 B 24. November 2026' });
    const ordinal = await lookup({ citation: 'Ra 2026/03/0027-5 RS 44' });
    for (const result of [dated, ordinal]) {
      expect(result.found).toBe(false);
      expect(result.guidance).toContain('Ra 2026/03/0027');
      expect(result.guidance).toContain(
        ' No decision was found under "Ra 2026/03/0027-5", so the sheet number "-5" was left off.',
      );
    }
  });

  it.each([
    [
      'times out',
      () => timeout('RisService.search:Judikatur exceeded its deadline.'),
      'RIS did not answer in time — so retry the same citation shortly.',
    ],
    [
      'is unavailable',
      () => serviceUnavailable('RIS returned HTTP 503.'),
      'RIS was unavailable — so retry the same citation shortly.',
    ],
    [
      'is rate-limited',
      () => new McpError(JsonRpcErrorCode.RateLimited, 'Fetch failed. Status: 429'),
      'RIS was limiting requests. Wait before retrying with fewer concurrent requests.',
    ],
    [
      'has a wait time',
      () => new McpError(JsonRpcErrorCode.RateLimited, 'Throttled', { retryAfter: 120 }),
      'RIS was limiting requests. Honor Retry-After (120 s) before retrying with fewer concurrent requests.',
    ],
    [
      'cannot reach the endpoint',
      () => new McpError(JsonRpcErrorCode.NotFound, 'Missing endpoint'),
      'RIS did not find the API endpoint. Ask the operator to check RIS_API_BASE_URL.',
    ],
    [
      'is refused',
      () => new McpError(JsonRpcErrorCode.Forbidden, 'Fetch failed. Status: 403'),
      'RIS refused access. Ask the operator to check access before retrying.',
    ],
    [
      'fails the same way every time',
      () =>
        serviceUnavailable('RIS answered with a redirect loop.', {
          reason: 'too_many_redirects',
          retryable: false,
        }),
      'RIS answers it the same way every time — so retrying will not help.',
    ],
  ])('stays a miss naming the failure when the second search %s', async (_case, failure, why) => {
    for (const citation of ['W213 2337298-1/5E', 'Ra 2026/03/0027-5 RS 1']) {
      searchCaseLaw.mockReset();
      searchCaseLaw.mockResolvedValueOnce(zeroHits()).mockRejectedValueOnce(failure());
      const result = await runToolContract(risLookupCitation, { citation });
      const bvwg = citation.startsWith('W');
      expect(result.structuredContent).toEqual({
        found: false,
        kind: 'case_number',
        guidance: bvwg
          ? CASE_MISS(
              'W213 2337298-1/5E',
              'Bvwg',
              `. The second search, for "W213 2337298-1" without the sheet number "/5E", failed — ${why}`,
            )
          : CASE_MISS(
              'Ra 2026/03/0027-5',
              'Vwgh',
              `. The second search, for "Ra 2026/03/0027" without the sheet number "-5", failed — ${why}`,
            ),
      });
      expectSameOnBothSurfaces(result);
    }
  });

  it('keeps a cancellation during the second search a cancellation', async () => {
    for (const failure of [
      () => new McpError(JsonRpcErrorCode.RequestCancelled, 'fetch GET … was aborted.'),
      () => timeout('RisService.search:Judikatur exceeded its deadline.'),
    ]) {
      const controller = new AbortController();
      searchCaseLaw.mockReset();
      searchCaseLaw.mockResolvedValueOnce(zeroHits()).mockImplementationOnce(() => {
        controller.abort();
        return Promise.reject(failure());
      });
      const err = await captureError(
        risLookupCitation.handler(
          risLookupCitation.input.parse({ citation: 'Ra 2026/03/0027-5' }),
          createMockContext({ errors: risLookupCitation.errors, signal: controller.signal }),
        ),
      );
      expect(err.code).toBe(failure().code);
    }
  });

  it('a failure of the first search is still the lookup’s', async () => {
    searchCaseLaw.mockRejectedValueOnce(serviceUnavailable('RIS returned HTTP 503.'));
    const err = await captureError(lookup({ citation: 'Ra 2026/03/0027-5' }));
    expect(err.data).toMatchObject({ reason: 'upstream_error' });
    expect(searchCaseLaw).toHaveBeenCalledTimes(1);
  });

  it('runs both searches on one budget (#85)', async () => {
    ris({});
    await lookup({ citation: 'Ra 2026/03/0027-5' });
    const [first, second] = searchCaseLaw.mock.calls.map((call) => call[2]);
    expect(first).toBeDefined();
    expect(second).toBe(first);
  });

  it('lists the other matches under the number searched', async () => {
    ris({ 'Ra 2026/03/0027': { ...page(VWGH), total: 4 } });
    const result = await lookup({ citation: 'Ra 2026/03/0027-5' });
    expect(result.alternatives_count).toBe(3);
    expect(result.resolution_note).toMatch(
      / 3 more matched — list them with ris_search_case_law court: vwgh, case_number: "Ra 2026\/03\/0027"\.$/u,
    );
  });
});

describe('risLookupCitation — a decision joining several numbers resolves by each (#148)', () => {
  it.each([
    ['LVwG-2025/49/1817-1', 'LVwG-2025/49/1817-1 bis LVwG-2025/49/1828-1'],
    ['LVwG-3/310', 'LVwG-3/310 u 311/13-2016'],
    ['LVwG-2025/49/1828-1', 'LVwG-2025/49/1817-1 bis LVwG-2025/49/1828-1'],
  ])('"%s" resolves to the decision stored as "%s"', async (citation, stored) => {
    const base = pageCarrying('search-lvwg-tirol.json', stored);
    searchCaseLaw.mockResolvedValue(base);
    const result = await runToolContract(risLookupCitation, { citation });
    expect(searchCaseLaw).toHaveBeenCalledTimes(1);
    expect(result.structuredContent).toMatchObject({
      found: true,
      record: { case_numbers: [stored] },
    });
    expectSameOnBothSurfaces(result);
  });

  it('a number a line break wraps is one number, not two', async () => {
    const stored = 'VGW-001/010/24511/2014';
    searchCaseLaw.mockResolvedValue(pageCarrying('search-lvwg-tirol.json', stored));
    const result = await lookup({ citation: 'VGW-001/010/\n24511/2014' });
    expect(searchCaseLaw.mock.calls.map(([{ caseNumber }]) => caseNumber)).toEqual([
      'VGW-001/010/ 24511/2014',
    ]);
    expect(result).toMatchObject({ found: true, record: { case_numbers: [stored] } });
  });
});

describe('risLookupCitation — a partless BGBl number in more than one part is ambiguous (#48)', () => {
  it('"BGBl. Nr. 50/2025" returns found:false naming Teil I, II, and III', async () => {
    const result = await resolveAgainst(searchGazette, 'search-bgblauth-50-2025.json', {
      citation: 'BGBl. Nr. 50/2025',
    });
    expect(searchGazette.mock.calls[0]?.[0]).toEqual({
      application: 'BgblAuth',
      number: '50/2025',
    });
    expect(result).toEqual({
      found: false,
      kind: 'gazette',
      guidance:
        'BGBl. Nr. 50/2025 names more than one gazette entry — number "50/2025" matched BGBl. I Nr. 50/2025, BGBl. II Nr. 50/2025 and BGBl. III Nr. 50/2025. From 1997 the federal gazette runs three parts that reuse numbers (I laws, II ordinances, III treaties), so the part is what picks one — retry with it, e.g. \'BGBl. I Nr. 50/2025\'. All matches: ris_search_gazette number: "50/2025".',
    });
    const text = (risLookupCitation.format!(result)[0] as { type: 'text'; text: string }).text;
    expect(text).toContain('**found**: false');
    expect(text).toContain(result.guidance);
    expect(text).not.toContain('### Resolved document');
  });

  it('applies to the 1997–2003 BgblPdf tier, which carries the part split too', async () => {
    const result = await resolveAgainst(searchGazette, 'search-bgblpdf-50-1999.json', {
      citation: 'BGBl. Nr. 50/1999',
    });
    expect(result.found).toBe(false);
    expect(result.guidance).toContain(
      'matched BGBl. I Nr. 50/1999, BGBl. II Nr. 50/1999 and BGBl. III Nr. 50/1999',
    );
  });

  it('resolves a partless number that only one part carries', async () => {
    const result = await resolveAgainst(searchGazette, 'search-bgblauth-50-2025-part1.json', {
      citation: 'BGBl. Nr. 50/2025',
    });
    expect(result.found).toBe(true);
    expect(documentNumberOf(result)).toBe('BGBLA_2025_I_50');
  });

  it('two parts are named with "and"', async () => {
    const base = page('search-bgblauth-50-2025.json');
    searchGazette.mockResolvedValue({ ...base, hits: base.hits.slice(0, 2), total: 2 });
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const result = await risLookupCitation.handler(
      risLookupCitation.input.parse({ citation: 'BGBl. Nr. 50/2025' }),
      ctx,
    );
    expect(result.guidance).toContain('matched BGBl. I Nr. 50/2025 and BGBl. III Nr. 50/2025.');
  });
});

describe('risLookupCitation — a gazette cite picks the hit from its own series (#65)', () => {
  /*
   * search-bgblpdf-1-1945.json is BgblPdf `Bundesgesetzblatt=1/1945`, captured 2026-10-17: RIS
   * files the 1945 Staatsgesetzblatt there beside the Bundesgesetzblatt, and the two share
   * Bgblnummer "1/1945" — BGBl. Nr. 1/1945 (1945_0_0) first, StGBl. Nr. 1/1945 (1945_1_0)
   * second. BgblAlt holds no 1945 entry at all, so the old StGBl.-to-BgblAlt route found nothing.
   */
  const PDF_1945 = 'search-bgblpdf-1-1945.json';

  /** The 1945 page with its hits reordered or cut — RIS order must never decide the series. */
  function pdf1945(pick: (hits: RisHit[]) => RisHit[]) {
    const base = page(PDF_1945);
    const hits = pick([...base.hits]);
    return { ...base, hits, total: hits.length };
  }

  it('"StGBl. Nr. 1/1945" searches BgblPdf and resolves to the Staatsgesetzblatt entry', async () => {
    const result = await resolveAgainst(searchGazette, PDF_1945, { citation: 'StGBl. Nr. 1/1945' });
    expect(searchGazette).toHaveBeenCalledTimes(1);
    expect(searchGazette.mock.calls[0]?.[0]).toEqual({ application: 'BgblPdf', number: '1/1945' });

    const parsed = risLookupCitation.output.parse(result);
    expect(parsed.found).toBe(true);
    expect(parsed.record).toMatchObject({
      document_number: '1945_1_0',
      promulgation: 'StGBl. Nr. 1/1945',
      short_title: '1. Proklamation über die Selbständigkeit Österreichs.',
    });
    // The BGBl. entry is another law that happens to share the number, not an alternative.
    expect(parsed.alternatives_count).toBeUndefined();
    expect(parsed.resolution_note).toBe(
      'Resolved via ris_search_gazette (BgblPdf) — number "1/1945". Number "1/1945" also names BGBl. Nr. 1/1945, an entry in another gazette series that shares its numbering — not an alternative.',
    );

    const text = (risLookupCitation.format!(result)[0] as { type: 'text'; text: string }).text;
    expect(text).toContain(`**resolution_note**: ${parsed.resolution_note}`);
    expect(text).toContain('**promulgation**: StGBl. Nr. 1/1945');
    expect(text).not.toContain('**alternatives_count**');
    expectRecordRendered(text, parsed.record as object);
  });

  it('"BGBl. Nr. 1/1945" resolves to the Bundesgesetzblatt entry, never the StGBl. one', async () => {
    const result = await resolveAgainst(searchGazette, PDF_1945, { citation: 'BGBl. Nr. 1/1945' });
    expect(searchGazette.mock.calls[0]?.[0]).toEqual({ application: 'BgblPdf', number: '1/1945' });
    expect(documentNumberOf(result)).toBe('1945_0_0');
    expect(result.record).toMatchObject({ promulgation: 'BGBl. Nr. 1/1945' });
    expect(result.alternatives_count).toBeUndefined();
    expect(result.resolution_note).toBe(
      'Resolved via ris_search_gazette (BgblPdf) — number "1/1945". Number "1/1945" also names StGBl. Nr. 1/1945, an entry in another gazette series that shares its numbering — not an alternative.',
    );
  });

  it.each([
    ['StGBl. Nr. 1/1945', '1945_1_0'],
    ['BGBl. Nr. 1/1945', '1945_0_0'],
  ])('%s keeps its pick whichever entry RIS lists first', async (citation, expected) => {
    for (const order of [(hits: RisHit[]) => hits, (hits: RisHit[]) => hits.reverse()]) {
      searchGazette.mockResolvedValue(pdf1945(order));
      const result = await risLookupCitation.handler(
        risLookupCitation.input.parse({ citation }),
        createMockContext({ errors: risLookupCitation.errors }),
      );
      expect(documentNumberOf(result)).toBe(expected);
    }
  });

  it('reads a year-first "StGBl. 1945/1" the same way', async () => {
    const result = await resolveAgainst(searchGazette, PDF_1945, { citation: 'StGBl. 1945/1' });
    expect(searchGazette.mock.calls[0]?.[0]).toEqual({ application: 'BgblPdf', number: '1/1945' });
    expect(documentNumberOf(result)).toBe('1945_1_0');
  });

  it('a number only the other series carries is a miss that names the entry it did match', async () => {
    // BGBl. ran no number 5 in 1945; RIS answers with StGBl. Nr. 5/1945 alone.
    searchGazette.mockResolvedValue(
      pdf1945((hits) => hits.filter((hit) => hit.documentNumber === '1945_1_0')),
    );
    const result = await risLookupCitation.handler(
      risLookupCitation.input.parse({ citation: 'BGBl. Nr. 1/1945' }),
      createMockContext({ errors: risLookupCitation.errors }),
    );
    expect(result).toEqual({
      found: false,
      kind: 'gazette',
      guidance:
        'No BGBl. entry for 1/1945 in BgblPdf — number "1/1945" matched only StGBl. Nr. 1/1945, an entry in another gazette series that shares its numbering. Verify the series against the cite; if StGBl. Nr. 1/1945 is the entry meant, retry with that citation. All matches: ris_search_gazette number: "1/1945".',
    });
    const text = (risLookupCitation.format!(result)[0] as { type: 'text'; text: string }).text;
    expect(text).toContain(result.guidance);
    expect(text).not.toContain('### Resolved document');
  });

  it('a 1945 StGBl. miss gets guidance about the StGBl., not about BGBl. parts', async () => {
    searchGazette.mockResolvedValue(zeroHits());
    const result = await risLookupCitation.handler(
      risLookupCitation.input.parse({ citation: 'StGBl. Nr. 999/1945' }),
      createMockContext({ errors: risLookupCitation.errors }),
    );
    expect(searchGazette.mock.calls[0]?.[0]).toEqual({
      application: 'BgblPdf',
      number: '999/1945',
    });
    expect(result).toEqual({
      found: false,
      kind: 'gazette',
      guidance:
        'No gazette entry for 999/1945 in BgblPdf. RIS carries the Staatsgesetzblatt for 1918–1920 (BgblAlt) and 1945 (BgblPdf); from 1946 the federal gazette is the BGBl. Verify the number and year against the cite; browse the surrounding range with ris_search_gazette published_from/published_to to find the actual number.',
    });
  });

  /*
   * BgblAlt files several gazettes under one Gesetzblattnummer space and names each entry's
   * gazette in Kundmachungsorgan. Captured 2026-10-17 (Gesetzblattnummer=1/<year>): 1918 lists
   * the Staatsgesetzblatt entry first, then the Reichsgesetzblatt one; 1920 lists BGBl. ahead of
   * StGBl.; 1938 lists the Gesetzblatt für das Land Österreich ahead of BGBl.
   */
  it.each([
    ['StGBl. Nr. 1/1918', 'search-bgblalt-1-1918.json', 'sgb1918_0001_00001', 'RGBl. Nr. 1/1918'],
    ['RGBl. Nr. 1/1918', 'search-bgblalt-1-1918.json', 'rgb1918_0001_00001', 'StGBl. Nr. 1/1918'],
    ['StGBl. Nr. 1/1920', 'search-bgblalt-1-1920.json', 'sgb1920_0001_00001', 'BGBl. Nr. 1/1920'],
    ['BGBl. Nr. 1/1920', 'search-bgblalt-1-1920.json', 'bgb1920_0001_00001', 'StGBl. Nr. 1/1920'],
    ['BGBl. Nr. 1/1938', 'search-bgblalt-1-1938.json', 'bgl1938_0001_00001', 'GBlÖ Nr. 1/1938'],
    ['GBlÖ Nr. 1/1938', 'search-bgblalt-1-1938.json', 'glo1938_0001_00001', 'BGBl. Nr. 1/1938'],
  ])(
    '%s stays on BgblAlt and resolves in its own gazette (%s → %s)',
    async (citation, name, expected, other) => {
      const result = await resolveAgainst(searchGazette, name, { citation });
      const number = citation.slice(citation.lastIndexOf(' ') + 1);
      expect(searchGazette.mock.calls[0]?.[0]).toEqual({ application: 'BgblAlt', number });
      expect(documentNumberOf(result)).toBe(expected);
      expect(result.alternatives_count).toBeUndefined();
      expect(result.resolution_note).toBe(
        `Resolved via ris_search_gazette (BgblAlt) — number "${number}". Number "${number}" also names ${other}, an entry in another gazette series that shares its numbering — not an alternative.`,
      );
    },
  );

  it('keeps every other-series hit out of alternatives_count, not one per distinct cite', async () => {
    // Two StGBl. entries share the number with the cited BGBl. one: both are another gazette's
    // documents, so nothing the cite could mean is left over.
    const base = page(PDF_1945);
    const stgbl = base.hits.find((hit) => hit.documentNumber === '1945_1_0')!;
    const hits = [...base.hits, { ...stgbl, documentNumber: '1945_2_0' }];
    searchGazette.mockResolvedValue({ ...base, hits, total: hits.length });
    const result = await risLookupCitation.handler(
      risLookupCitation.input.parse({ citation: 'BGBl. Nr. 1/1945' }),
      createMockContext({ errors: risLookupCitation.errors }),
    );
    expect(documentNumberOf(result)).toBe('1945_0_0');
    expect(result.alternatives_count).toBeUndefined();
    expect(result.resolution_note).toBe(
      'Resolved via ris_search_gazette (BgblPdf) — number "1/1945". Number "1/1945" also names StGBl. Nr. 1/1945, an entry in another gazette series that shares its numbering — not an alternative.',
    );
  });

  it('keeps a hit whose gazette is not recorded, rather than reading it as another series', async () => {
    const base = page('search-bgblalt-1-1920.json');
    const unlabelled = base.hits.map((hit) => ({
      ...hit,
      metadata: { ...hit.metadata, promulgation: undefined },
    }));
    searchGazette.mockResolvedValue({ ...base, hits: unlabelled });
    const result = await risLookupCitation.handler(
      risLookupCitation.input.parse({ citation: 'StGBl. Nr. 1/1920' }),
      createMockContext({ errors: risLookupCitation.errors }),
    );
    expect(result.found).toBe(true);
    expect(result.alternatives_count).toBe(1);
  });
});

describe('risLookupCitation — the "Reichs-Gesetz-Blatt" spelling reads as the RGBl.', () => {
  /*
   * search-bgblalt-33-1868.json is BgblAlt `Gesetzblattnummer=33/1868` (2026-11-09): one entry,
   * rgb1868_0033_00067, its Kundmachungsorgan "Reichs-Gesetz-Blatt für das Kaiserthum Österreich".
   */
  const RGB_1868 = 'search-bgblalt-33-1868.json';

  it('resolves "RGBl. Nr. 33/1868" to that entry, of its own series', async () => {
    const result = await resolveAgainst(searchGazette, RGB_1868, { citation: 'RGBl. Nr. 33/1868' });
    expect(searchGazette.mock.calls[0]?.[0]).toEqual({ application: 'BgblAlt', number: '33/1868' });
    expect(documentNumberOf(result)).toBe('rgb1868_0033_00067');
    expect(result.resolution_note).toBe(
      'Resolved via ris_search_gazette (BgblAlt) — number "33/1868".',
    );
  });

  it('never resolves a StGBl. cite to it — the entry names its own gazette', async () => {
    const result = await resolveAgainst(searchGazette, RGB_1868, {
      citation: 'StGBl. Nr. 33/1868',
    });
    expect(result).toEqual({
      found: false,
      kind: 'gazette',
      guidance:
        'No StGBl. entry for 33/1868 in BgblAlt — number "33/1868" matched only RGBl. Nr. 33/1868, an entry in another gazette series that shares its numbering. Verify the series against the cite; if RGBl. Nr. 33/1868 is the entry meant, retry with that citation. All matches: ris_search_gazette number: "33/1868".',
    });
  });

  it('resolves the ABGB-era promulgation string by its RGBl. cite, naming the StGBl. change', async () => {
    const result = await resolveAgainst(searchGazette, RGB_1868, {
      citation: 'RGBl. Nr. 33/1868 zuletzt geändert durch StGBl. Nr. 47/1945',
    });
    expect(documentNumberOf(result)).toBe('rgb1868_0033_00067');
    expect(result.resolution_note).toBe(
      'Resolved via ris_search_gazette (BgblAlt) — number "33/1868". The entry also cites StGBl. Nr. 47/1945 (zuletzt geändert durch) — look it up as its own citation.',
    );
  });
});

/** Thread CPU time of one resolution of `input`, in microseconds. */
async function cpuMicros(input: Record<string, unknown>): Promise<number> {
  const ctx = createMockContext({ errors: risLookupCitation.errors });
  const parsed = risLookupCitation.input.parse(input);
  const start = process.threadCpuUsage();
  await risLookupCitation.handler(parsed, ctx);
  const used = process.threadCpuUsage(start);
  return used.user + used.system;
}

/**
 * Resolve `build(size)` as the citation, beside `input`, at each doubling size across a 64×
 * span — 5,000 to 320,000 characters by default: every size stays under 250 ms of CPU, and the
 * largest under 256× the smallest. A regex-heavy shape starts lower (`from` 1,250 tops out at
 * 80,000) to stay under the input size where Bun's regex engine switches modes. Every size
 * also ends the same way as the smallest — the same found, kind, and request count — so a size
 * that turned fast by taking another route fails.
 */
async function expectLinearResolution(
  build: (size: number) => string,
  input: Record<string, unknown>,
  from = 5_000,
): Promise<void> {
  const requests = () =>
    searchLegislation.mock.calls.length +
    searchCaseLaw.mock.calls.length +
    searchGazette.mock.calls.length;
  const outcome = async (size: number) => {
    const before = requests();
    const { found, kind } = await lookup({ ...input, citation: build(size) });
    return { found, kind, requests: requests() - before };
  };
  const time = (size: number) => cpuMicros({ ...input, citation: build(size) });
  const expected = await outcome(from);
  await time(from); // warm-up
  const timings: number[] = [];
  for (let size = from; size <= from * 64; size *= 2) {
    expect(await outcome(size), `${size} chars`).toStrictEqual(expected);
    const micros = Math.min(await time(size), await time(size));
    expect(micros, `${size} chars`).toBeLessThan(250_000);
    timings.push(Math.max(micros, 1));
  }
  expect(timings.at(-1)! / timings[0]!).toBeLessThan(256);
}

describe('risLookupCitation — ranking stays linear in the citation length (#48, #78)', () => {
  it.each([
    ['a whitespace run', (n: number) => `G${' '.repeat(n)}13/2025`],
    ['repeated openers with one closer', (n: number) => `G13/2025${'('.repeat(n)})`],
    ['repeated ua suffixes', (n: number) => `G13/2025${' ua'.repeat(Math.floor(n / 3))}`],
  ])('%s', { timeout: 0 }, async (_shape, build) => {
    searchCaseLaw.mockResolvedValue(page('search-vfgh-gz-joined.json'));
    await expectLinearResolution(build, { court: 'vfgh', kind: 'case_number' });
  });

  // A norm cite ranked against the AlVG capture, the year-stripped rank in play (#78).
  it.each([
    ['a whitespace run before a year-like word', (n: number) => `AlVG${' '.repeat(n)}1977x §1`],
    ['repeated years', (n: number) => `AlVG${' 1977'.repeat(Math.floor(n / 5))} §1`],
    [
      'one long line of digits ending in a break before a cited year',
      (n: number) => `AlVG ${'1'.repeat(n)}\n1977 §1`,
    ],
    [
      'breaks throughout before a year-like word',
      (n: number) => `AlVG${'  \r\n'.repeat(Math.floor(n / 4))}1977x §1`,
    ],
  ] as const)('%s', { timeout: 0 }, async (_shape, build) => {
    searchLegislation.mockResolvedValue(page('search-brkons-alvg-1977.json'));
    await expectLinearResolution(build, {}, 1_250);
  });

  it('a digit run before a cited year, across the full 5k–320k span', { timeout: 0 }, async () => {
    searchLegislation.mockResolvedValue(page('search-brkons-alvg-1977.json'));
    await expectLinearResolution((n) => `A${'1'.repeat(n)} 1977 §1`, {});
  });
});

/**
 * Assert `content[]` reads back the result `structuredContent` carries: found and kind, then the
 * resolution note and the record block on a hit, or the whole guidance on a miss.
 */
function expectSameOnBothSurfaces(result: ToolResult): void {
  const structured = result.structuredContent as {
    found: boolean;
    guidance?: string;
    kind: string;
    record?: Record<string, unknown>;
    resolution_note?: string;
  };
  const text = contentText(result);
  const head = `⟨strong⟩found⟨/strong⟩: ${structured.found}\n⟨strong⟩kind⟨/strong⟩: ${structured.kind}`;
  if (structured.record === undefined) {
    expect(readCommonMark(text)).toBe(`${head}\n\n${structured.guidance}`);
    return;
  }
  expect(readCommonMark(text)).toContain(
    `${head}\n⟨strong⟩resolution_note⟨/strong⟩: ${structured.resolution_note}\n\n${RECORD_HEADING}`,
  );
  expectRecordRendered(text, structured.record);
}

describe('risLookupCitation — an RIS ELI is read before any cite parsing (#110)', () => {
  it.each([
    [
      'https://www.ris.bka.gv.at/eli/bgbl/1974/60/P75/NOR12029618',
      'BrKons',
      'NOR12029618',
      'search-brkons-nor12029618.json',
    ],
    [
      'https://ris.bka.gv.at/eli/bgbl/i/1999/165/A2P4/NOR40212006',
      'BrKons',
      'NOR40212006',
      'search-brkons-nor40212006.json',
    ],
    [
      'https://www.ris.bka.gv.at/eli/jgs/1811/946/P1/NOR12017691',
      'BrKons',
      'NOR12017691',
      'search-brkons-nor12017691.json',
    ],
    // No longer in force: RIS finds it only when no in-force date is sent.
    [
      'https://ris.bka.gv.at/eli/bgbl/1978/565/A2P4/NOR12009176',
      'BrKons',
      'NOR12009176',
      'search-brkons-nor12009176.json',
    ],
    [
      'https://ogd.ris.bka.gv.at/eli/lgbl/NI/2018/13/P0/LNO40026933',
      'LrKons',
      'LNO40026933',
      'search-lrkons-lno40026933.json',
    ],
    // Niederösterreich's Gliederungszahl layout names no gazette number at all.
    [
      'https://ris.bka.gv.at/eli/lgbl/NI/0824/A13/LNO40086080',
      'LrKons',
      'LNO40086080',
      'search-lrkons-lno40086080.json',
    ],
    // Nothing is fetched from the link, so plain http reads like https.
    [
      'http://www.ris.bka.gv.at/eli/bgbl/1974/60/P75/NOR12029618',
      'BrKons',
      'NOR12029618',
      'search-brkons-nor12029618.json',
    ],
  ] as const)(
    'resolves %s as a norm through one search for its document number, with no in-force date or state',
    async (citation, application, documentNumber, fixtureName) => {
      searchLegislation.mockResolvedValue(page(fixtureName));
      const result = await runToolContract(risLookupCitation, { citation });

      expect(result.isError).not.toBe(true);
      expect(searchLegislation.mock.calls.map(([params]) => params)).toEqual([
        { application, pageSize: 100, query: documentNumber },
      ]);
      expect(searchGazette).not.toHaveBeenCalled();
      expect(searchCaseLaw).not.toHaveBeenCalled();
      const record = toLegislationRecord(page(fixtureName).hits[0]!, application);
      expect(record.document_number).toBe(documentNumber);
      expect(result.structuredContent).toEqual({
        found: true,
        kind: 'norm',
        record,
        resolution_note: `Resolved via ris_search_legislation (${application}) — query "${documentNumber}", the document number the ELI ends in, across every version.`,
      });
      expectSameOnBothSurfaces(result);
    },
  );

  it.each([
    [
      'https://ogd.ris.bka.gv.at/eli/lgbl/SA/2026/103/20261104',
      { application: 'LgblAuth', number: '103/2026', state: 'salzburg' },
      'LGBLA_SA_20261104_103',
      'search-lgblauth-103-2026-salzburg.json',
      'number "103/2026", scope: salzburg',
    ],
    [
      'https://www.ris.bka.gv.at/eli/bgbl/II/2026/317/20261103',
      { application: 'BgblAuth', number: '317/2026', part: 'part2' },
      'BGBLA_2026_II_317',
      'search-bgblauth-317-2026-part2.json',
      'number "317/2026", part 2',
    ],
    // Older state ELIs write the state code in lowercase.
    [
      'https://ogd.ris.bka.gv.at/eli/lgbl/ka/2014/10/20140228',
      { application: 'LgblAuth', number: '10/2014', state: 'kaernten' },
      'LGBLA_KA_20140228_10',
      'search-lgblauth-10-2014-kaernten.json',
      'number "10/2014", scope: kaernten',
    ],
    [
      'http://ogd.ris.bka.gv.at/eli/lgbl/SA/2026/103/20261104',
      { application: 'LgblAuth', number: '103/2026', state: 'salzburg' },
      'LGBLA_SA_20261104_103',
      'search-lgblauth-103-2026-salzburg.json',
      'number "103/2026", scope: salzburg',
    ],
    [
      'http://www.ris.bka.gv.at/eli/bgbl/II/2026/317/20261103',
      { application: 'BgblAuth', number: '317/2026', part: 'part2' },
      'BGBLA_2026_II_317',
      'search-bgblauth-317-2026-part2.json',
      'number "317/2026", part 2',
    ],
  ] as const)(
    'resolves %s as a gazette through the gazette search for its number and part or state',
    async (citation, params, documentNumber, fixtureName, filters) => {
      searchGazette.mockResolvedValue(page(fixtureName));
      const result = await runToolContract(risLookupCitation, { citation });

      expect(result.isError).not.toBe(true);
      expect(searchGazette.mock.calls.map(([sent]) => sent)).toEqual([
        { ...params, pageSize: 100 },
      ]);
      expect(searchLegislation).not.toHaveBeenCalled();
      const record = toGazetteRecord(page(fixtureName).hits[0]!, params.application);
      expect(record.document_number).toBe(documentNumber);
      expect(result.structuredContent).toEqual({
        found: true,
        kind: 'gazette',
        record,
        resolution_note: `Resolved via ris_search_gazette (${params.application}) — ${filters}, from the ELI, which names entry ${documentNumber}.`,
      });
      expectSameOnBothSurfaces(result);
    },
  );

  it.each([
    [
      'a federal provision of a dRGBl. law',
      'https://www.ris.bka.gv.at/eli/drgbl/1897/219/P1/NOR40069773',
      'search-brkons-ugb-section-1.json',
      'NOR40069773',
    ],
    [
      'a state provision',
      'https://ris.bka.gv.at/eli/lgbl/SA/2008/52/P1/LSB40028116',
      'search-lrkons-abkuerzung.json',
      'LSB40028116',
    ],
    [
      'a federal gazette entry',
      'https://www.ris.bka.gv.at/eli/bgbl/II/2025/50/20250324',
      'search-bgblauth-50-2025.json',
      'BGBLA_2025_II_50',
    ],
  ])(
    'resolves %s to the hit carrying the ELI’s document number, not the first hit',
    async (_layout, citation, fixtureName, documentNumber) => {
      const hits = page(fixtureName).hits;
      expect(hits.findIndex((hit) => hit.documentNumber === documentNumber)).toBeGreaterThan(0);
      searchLegislation.mockResolvedValue(page(fixtureName));
      searchGazette.mockResolvedValue(page(fixtureName));
      const result = await runToolContract(risLookupCitation, { citation });

      expect(result.structuredContent).toMatchObject({
        found: true,
        record: { document_number: documentNumber },
      });
      expect(result.structuredContent).not.toHaveProperty('alternatives_count');
      expectSameOnBothSurfaces(result);
    },
  );

  it('returns found:false, kind:"norm" when no hit carries the document number the ELI ends in', async () => {
    searchLegislation.mockResolvedValueOnce(zeroHits());
    const missing = await runToolContract(risLookupCitation, {
      citation: 'https://www.ris.bka.gv.at/eli/bgbl/1974/60/P75/NOR99999999',
    });
    // A page holding another provision is a miss too, never that provision.
    searchLegislation.mockResolvedValueOnce(page('search-brkons-nor12029618.json'));
    const other = await runToolContract(risLookupCitation, {
      citation: 'https://www.ris.bka.gv.at/eli/bgbl/1974/60/P75/NOR12029619',
    });

    expect(searchLegislation.mock.calls.map(([params]) => params)).toEqual([
      { application: 'BrKons', pageSize: 100, query: 'NOR99999999' },
      { application: 'BrKons', pageSize: 100, query: 'NOR12029619' },
    ]);
    for (const [result, documentNumber] of [
      [missing, 'NOR99999999'],
      [other, 'NOR12029619'],
    ] as const) {
      expect(result.structuredContent).toEqual({
        found: false,
        kind: 'norm',
        guidance: `No consolidated provision in BrKons carries document number "${documentNumber}", the one the ELI ends in — a search for it across every version found none. Verify the ELI against the eli of a ris_search_legislation record, or resolve the provision by its cite ('§ 6 DSG').`,
      });
      expectSameOnBothSurfaces(result);
    }
  });

  it('returns found:false, kind:"gazette" when no entry carries the document number the ELI names', async () => {
    // The date is part of a state entry's document number, so another date names no entry here.
    searchGazette.mockResolvedValueOnce(page('search-lgblauth-103-2026-salzburg.json'));
    const state = await runToolContract(risLookupCitation, {
      citation: 'https://ogd.ris.bka.gv.at/eli/lgbl/SA/2026/103/20260101',
    });
    searchGazette.mockResolvedValueOnce(zeroHits());
    const federal = await runToolContract(risLookupCitation, {
      citation: 'https://www.ris.bka.gv.at/eli/bgbl/III/2026/999/20261103',
    });

    expect(state.structuredContent).toEqual({
      found: false,
      kind: 'gazette',
      guidance:
        'No entry in LgblAuth for number "103/2026", scope: salzburg carries document number "LGBLA_SA_20260101_103", the one the ELI names. Verify the ELI against the eli or document_url of a ris_search_gazette record; list the entries for that number with ris_search_gazette number: "103/2026", scope: salzburg.',
    });
    expect(federal.structuredContent).toEqual({
      found: false,
      kind: 'gazette',
      guidance:
        'No entry in BgblAuth for number "999/2026", part 3 carries document number "BGBLA_2026_III_999", the one the ELI names. Verify the ELI against the eli or document_url of a ris_search_gazette record; list the entries for that number with ris_search_gazette number: "999/2026", part: part3.',
    });
    expectSameOnBothSurfaces(state);
    expectSameOnBothSurfaces(federal);
  });

  // A refused path that spells no gazette cite (a part the BGBl. never had, a provision's path
  // without or after its document number) is answered with the reader's reason.
  it.each([
    [
      'https://www.ris.bka.gv.at/eli/bgbl/IV/2026/317/20261103',
      '/eli/bgbl/{I|II|III}/{year}/{number}/{yyyymmdd}',
    ],
    ['https://www.ris.bka.gv.at/eli/bgbl/1974/60/P75', "a consolidated provision's ELI"],
    [
      'https://www.ris.bka.gv.at/eli/bgbl/1974/60/P75/NOR12029618/',
      "a consolidated provision's ELI",
    ],
    // A segment mixing letters and digits names a provision, not the work, with a part or without.
    ['https://www.ris.bka.gv.at/eli/bgbl/1974/60/A2P4', "a consolidated provision's ELI"],
    ['https://www.ris.bka.gv.at/eli/bgbl/1974/60/19740129/de1', "a consolidated provision's ELI"],
    ['https://www.ris.bka.gv.at/eli/rgbl/1868/33/P1', "a consolidated provision's ELI"],
    ['https://www.ris.bka.gv.at/eli/bgbl/i/1999/165/A2P4', "a consolidated provision's ELI"],
    [
      'https://www.ris.bka.gv.at/eli/bgbl/i/1999/165/A2P4/NOR40212006/',
      "a consolidated provision's ELI",
    ],
    ['https://ris.bka.gv.at/eli/lgbl/SA/2008/52/P1', "a consolidated provision's ELI"],
    ['https://ris.bka.gv.at:8443/eli/bgbl/1974/60/P75/NOR12029618', 'default port'],
  ])(
    'returns found:false, kind:"unknown" for %s with the reader’s reason, searching nothing',
    async (citation, named) => {
      const read = readDocumentLink(citation);
      if (read === null || !('error' in read)) throw new Error('expected the reader to refuse it');
      const result = await runToolContract(risLookupCitation, { citation });

      expect(result.structuredContent).toEqual({
        found: false,
        kind: 'unknown',
        guidance: `Could not read the ELI link — ${read.error} Nothing was searched. Pass the eli of a ris_search_legislation or ris_search_gazette record, or cite the document as a provision ('§ 6 DSG') or a gazette number ('BGBl. I Nr. 165/1999').`,
      });
      expect(read.error).toContain(named);
      expect(searchLegislation).not.toHaveBeenCalled();
      expect(searchGazette).not.toHaveBeenCalled();
      expect(searchCaseLaw).not.toHaveBeenCalled();
      expectSameOnBothSurfaces(result);
    },
  );

  /*
   * 0.6.1 classified every ELI as the cite its path spells. A path the reader refuses that spells
   * a gazette cite — series, part or state, year, number — still is, so the answer 0.6.1 gave
   * stands: the gazette route's own request (no part read from "/bgbl/II/") and its own note.
   */
  it.each([
    ['without its date', 'https://ogd.ris.bka.gv.at/eli/bgbl/II/2026/317'],
    ['without its date or scheme', 'www.ris.bka.gv.at/eli/bgbl/II/2026/317'],
    ['without its date, over http', 'http://www.ris.bka.gv.at/eli/bgbl/II/2026/317'],
    ['with a trailing slash', 'https://www.ris.bka.gv.at/eli/bgbl/II/2026/317/20261103/'],
    [
      'with language and format segments',
      'https://www.ris.bka.gv.at/eli/bgbl/II/2026/317/20261103/de/html',
    ],
    ['with a seven-digit date', 'https://www.ris.bka.gv.at/eli/bgbl/II/2026/317/2026110'],
    [
      'on a port other than the default',
      'https://ris.bka.gv.at:8443/eli/bgbl/II/2026/317/20261103',
    ],
  ])('classifies a federal gazette ELI %s as the cite its path spells', async (_form, citation) => {
    const link = citation.includes('://') ? citation : `https://${citation}`;
    expect(readDocumentLink(link)).toHaveProperty('error');
    searchGazette.mockResolvedValue(page('search-bgblauth-317-2026-part2.json'));
    const result = await runToolContract(risLookupCitation, { citation });

    expect(searchGazette.mock.calls.map(([sent]) => sent)).toEqual([
      { application: 'BgblAuth', number: '317/2026' },
    ]);
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(result.structuredContent).toEqual({
      found: true,
      kind: 'gazette',
      record: toGazetteRecord(page('search-bgblauth-317-2026-part2.json').hits[0]!, 'BgblAuth'),
      resolution_note: 'Resolved via ris_search_gazette (BgblAuth) — number "317/2026".',
    });
    expect(result.structuredContent).toMatchObject({
      record: { document_number: 'BGBLA_2026_II_317' },
    });
    expectSameOnBothSurfaces(result);
  });

  it.each([
    [
      'https://ogd.ris.bka.gv.at/eli/lgbl/SA/2026/103',
      'salzburg',
      '103/2026',
      'search-lgblauth-103-2026-salzburg.json',
      'LGBLA_SA_20261104_103',
    ],
    [
      'https://ogd.ris.bka.gv.at/eli/lgbl/ka/2014/10/20140228/',
      'kaernten',
      '10/2014',
      'search-lgblauth-10-2014-kaernten.json',
      'LGBLA_KA_20140228_10',
    ],
  ] as const)(
    'classifies the state gazette ELI %s as its cite, searched in the hinted state',
    async (citation, state, number, fixtureName, documentNumber) => {
      expect(readDocumentLink(citation)).toHaveProperty('error');
      searchGazette.mockResolvedValue(page(fixtureName));
      const result = await runToolContract(risLookupCitation, { citation, state });

      expect(searchGazette.mock.calls.map(([sent]) => sent)).toEqual([
        { application: 'LgblAuth', number, state },
      ]);
      expect(result.structuredContent).toMatchObject({
        found: true,
        kind: 'gazette',
        record: { document_number: documentNumber },
        resolution_note: `Resolved via ris_search_gazette (LgblAuth) — number "${number}", scope: ${state}.`,
      });
      expectSameOnBothSurfaces(result);
    },
  );

  it('asks for the state of a refused state gazette ELI given without a hint, as a cite would', async () => {
    const result = await runToolContract(risLookupCitation, {
      citation: 'https://ogd.ris.bka.gv.at/eli/lgbl/SA/2026/103',
    });

    expect(result.structuredContent).toEqual({
      found: false,
      kind: 'gazette',
      guidance:
        'Cannot resolve LGBl. Nr. 103/2026 without a state — each of the nine Bundesländer keeps its own Landesgesetzblatt, so nothing was searched. Set state to the issuing Bundesland and retry; codes: ris_list_reference topic states.',
    });
    expect(searchGazette).not.toHaveBeenCalled();
    expectSameOnBothSurfaces(result);
  });

  it('classifies the work-level ELI /eli/bgbl/i/1999/165 as BGBl. Nr. 165/1999, as before', async () => {
    searchGazette.mockResolvedValue(page('search-bgblpdf-165-1999-part1.json'));
    const result = await runToolContract(risLookupCitation, {
      citation: 'https://www.ris.bka.gv.at/eli/bgbl/i/1999/165',
    });

    // "bgbl/i" carries no part the cite reader reads, so the number is searched across parts.
    expect(searchGazette.mock.calls.map(([sent]) => sent)).toEqual([
      { application: 'BgblPdf', number: '165/1999' },
    ]);
    expect(result.structuredContent).toMatchObject({
      found: true,
      kind: 'gazette',
      record: { document_number: '1999_165_1' },
      resolution_note: 'Resolved via ris_search_gazette (BgblPdf) — number "165/1999".',
    });
    expectSameOnBothSurfaces(result);
  });

  /*
   * A federal ELI before 1997 names no part ("/eli/bgbl/1974/60", the StGB's gazette), nor does
   * one in an older series. 0.6.1 classified it as the cite its path spells, so the work itself —
   * the bare path, or one followed only by date, language, or format segments — still is.
   */
  it.each([
    'https://www.ris.bka.gv.at/eli/bgbl/1974/60',
    'https://www.ris.bka.gv.at/eli/bgbl/1974/60/',
    'https://www.ris.bka.gv.at/eli/bgbl/1974/60/de',
    'https://www.ris.bka.gv.at/eli/bgbl/1974/60/19740129',
    'https://www.ris.bka.gv.at/eli/bgbl/1974/60/19740129/de/html/',
    'www.ris.bka.gv.at/eli/bgbl/1974/60',
    'http://ris.bka.gv.at/eli/bgbl/1974/60',
    'https://ris.bka.gv.at:8443/eli/bgbl/1974/60',
  ])(
    'searches %s, a gazette ELI without a part, as the cite BGBl. Nr. 60/1974',
    async (citation) => {
      const link = citation.includes('://') ? citation : `https://${citation}`;
      expect(readDocumentLink(link)).toHaveProperty('error');
      searchGazette.mockResolvedValue(zeroHits());
      const asCite = await lookup({ citation: 'BGBl. Nr. 60/1974' });
      const result = await runToolContract(risLookupCitation, { citation });

      expect(searchGazette.mock.calls.map(([sent]) => sent)).toEqual([
        { application: 'BgblPdf', number: '60/1974' },
        { application: 'BgblPdf', number: '60/1974' },
      ]);
      expect(searchLegislation).not.toHaveBeenCalled();
      expect(result.structuredContent).toEqual(asCite);
      expect(result.structuredContent).toMatchObject({ found: false, kind: 'gazette' });
      expectSameOnBothSurfaces(result);
    },
  );

  it.each([
    [
      'https://www.ris.bka.gv.at/eli/bgbl/1961/194/19610628/',
      undefined,
      'BGBl. Nr. 194/1961',
      { application: 'BgblPdf', number: '194/1961' },
      'search-bgblpdf-194-1961.json',
      '1961_194_0',
    ],
    [
      'https://www.ris.bka.gv.at/eli/rgbl/1868/33',
      undefined,
      'RGBl. Nr. 33/1868',
      { application: 'BgblAlt', number: '33/1868' },
      'search-bgblalt-33-1868.json',
      'rgb1868_0033_00067',
    ],
    // The 1945 StGBl. shares its numbers with the BGBl.; the path's series picks the entry.
    [
      'https://www.ris.bka.gv.at/eli/stgbl/1945/1/de',
      undefined,
      'StGBl. Nr. 1/1945',
      { application: 'BgblPdf', number: '1/1945' },
      'search-bgblpdf-1-1945.json',
      '1945_1_0',
    ],
    [
      'https://www.ris.bka.gv.at/eli/stgbl/1920/1',
      undefined,
      'StGBl. Nr. 1/1920',
      { application: 'BgblAlt', number: '1/1920' },
      'search-bgblalt-1-1920.json',
      'sgb1920_0001_00001',
    ],
    [
      'https://www.ris.bka.gv.at/eli/gbloe/1938/1',
      undefined,
      'GBlÖ Nr. 1/1938',
      { application: 'BgblAlt', number: '1/1938' },
      'search-bgblalt-1-1938.json',
      'glo1938_0001_00001',
    ],
    [
      'https://ogd.ris.bka.gv.at/eli/lgbl/2014/10',
      'kaernten',
      'LGBl. Nr. 10/2014',
      { application: 'LgblAuth', number: '10/2014', state: 'kaernten' },
      'search-lgblauth-10-2014-kaernten.json',
      'LGBLA_KA_20140228_10',
    ],
  ] as const)(
    'resolves %s, a gazette ELI without a part or state, as its cite does',
    async (citation, state, cite, params, fixtureName, documentNumber) => {
      expect(readDocumentLink(citation)).toHaveProperty('error');
      searchGazette.mockResolvedValue(page(fixtureName));
      const asCite = await lookup({ citation: cite, state });
      const result = await runToolContract(risLookupCitation, { citation, state });

      expect(searchGazette.mock.calls.map(([sent]) => sent)).toEqual([params, params]);
      expect(result.structuredContent).toEqual(asCite);
      expect(result.structuredContent).toMatchObject({
        found: true,
        kind: 'gazette',
        record: { document_number: documentNumber },
      });
      expectSameOnBothSurfaces(result);
    },
  );

  it('sends neither in_force_as_of nor state with a consolidated ELI, and says so', async () => {
    searchLegislation.mockResolvedValue(page('search-brkons-nor12009176.json'));
    const result = await runToolContract(risLookupCitation, {
      citation: 'https://ris.bka.gv.at/eli/bgbl/1978/565/A2P4/NOR12009176',
      in_force_as_of: '2026-11-09',
      state: 'wien',
    });

    expect(searchLegislation.mock.calls.map(([params]) => params)).toEqual([
      { application: 'BrKons', pageSize: 100, query: 'NOR12009176' },
    ]);
    expect(result.structuredContent).toMatchObject({
      found: true,
      kind: 'norm',
      record: { document_number: 'NOR12009176' },
      resolution_note:
        'Resolved via ris_search_legislation (BrKons) — query "NOR12009176", the document number the ELI ends in, across every version. in_force_as_of and state do not apply to an ELI, which names one version of one provision.',
    });
    expectSameOnBothSurfaces(result);
  });

  it.each([
    ['consolidated', 'https://www.ris.bka.gv.at/eli/bgbl/1974/60/P75/NOR12029618'],
    ['gazette', 'https://www.ris.bka.gv.at/eli/bgbl/II/2026/317/20261103'],
  ])('maps an upstream failure on the %s ELI search to upstream_error', async (_kind, citation) => {
    const failure = serviceUnavailable('RIS returned an HTML error page.', {});
    searchLegislation.mockRejectedValue(failure);
    searchGazette.mockRejectedValue(failure);
    const error = await contractError(risLookupCitation, { citation });
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.data).toMatchObject({ reason: 'upstream_error' });
  });

  it('parses an ELI as a citation under a forced kind, as before', async () => {
    searchGazette.mockResolvedValue(zeroHits());
    const result = await runToolContract(risLookupCitation, {
      citation: 'https://www.ris.bka.gv.at/eli/bgbl/1974/60/P75/NOR12029618',
      kind: 'gazette',
    });

    // Read as an ELI, it would be one legislation search for NOR12029618.
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(searchGazette).toHaveBeenCalledTimes(1);
    expect(result.structuredContent).toMatchObject({ found: false, kind: 'gazette' });
  });

  it.each([
    ['an ELI on another host', 'http://data.europa.eu/eli/reg/2016/679/oj'],
    [
      'a Dokument.wxe web view',
      'https://www.ris.bka.gv.at/Dokument.wxe?Abfrage=Bundesnormen&Dokumentnummer=NOR40262691',
    ],
    // Not an ELI, so the gate never reads it: no ELI-link guidance for a view the reader refuses.
    [
      'a Dokument.wxe web view the reader refuses',
      'https://www.ris.bka.gv.at/Dokument.wxe?Abfrage=Foo&Dokumentnummer=NOR40262691',
    ],
  ])('leaves %s to classification, as before', async (_link, citation) => {
    const result = await runToolContract(risLookupCitation, { citation });
    expect(result.structuredContent).toEqual({
      found: false,
      kind: 'unknown',
      guidance: UNCLASSIFIED(citation),
    });
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(searchGazette).not.toHaveBeenCalled();
    expect(searchCaseLaw).not.toHaveBeenCalled();
  });

  it.each([
    ' www.ris.bka.gv.at/eli/bgbl/1974/60/P75/NOR12029618 ',
    'RIS.BKA.GV.AT/eli/bgbl/1974/60/P75/NOR12029618',
  ])('reads "%s", an RIS ELI without its scheme, exactly as the https link', async (citation) => {
    searchLegislation.mockResolvedValue(page('search-brkons-nor12029618.json'));
    const schemeless = await runToolContract(risLookupCitation, { citation });
    const https = await runToolContract(risLookupCitation, {
      citation: 'https://www.ris.bka.gv.at/eli/bgbl/1974/60/P75/NOR12029618',
    });

    expect(searchLegislation.mock.calls.map(([params]) => params)).toEqual([
      { application: 'BrKons', pageSize: 100, query: 'NOR12029618' },
      { application: 'BrKons', pageSize: 100, query: 'NOR12029618' },
    ]);
    expect(searchGazette).not.toHaveBeenCalled();
    expect(schemeless.structuredContent).toMatchObject({
      found: true,
      kind: 'norm',
      record: { document_number: 'NOR12029618' },
    });
    expect(schemeless.structuredContent).toEqual(https.structuredContent);
    expect(contentText(schemeless)).toBe(contentText(https));
    expectSameOnBothSurfaces(schemeless);
  });

  it('leaves an /eli/ path on another host without a scheme to classification', async () => {
    const citation = 'data.europa.eu/eli/reg/2016/679/oj';
    const result = await runToolContract(risLookupCitation, { citation });
    expect(result.structuredContent).toEqual({
      found: false,
      kind: 'unknown',
      guidance: UNCLASSIFIED(citation),
    });
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(searchGazette).not.toHaveBeenCalled();
  });

  it('every ELI example in citation_formats is read as an ELI', async () => {
    const eli = RIS_CITATION_FORMATS.find((format) => format.kind === 'eli');
    expect(eli?.examples.length).toBeGreaterThan(0);
    for (const citation of eli?.examples ?? []) {
      searchLegislation.mockReset().mockResolvedValue(zeroHits());
      searchGazette.mockReset().mockResolvedValue(zeroHits());
      await lookup({ citation });
      const sent = [...searchLegislation.mock.calls, ...searchGazette.mock.calls].map(
        ([params]) => params as Record<string, unknown>,
      );
      expect(sent, citation).toHaveLength(1);
      expect(sent[0], citation).toMatchObject({ pageSize: 100 });
    }
  });

  it('advertises the ELI on the tool, the citation field, and citation_formats', () => {
    const shape = risLookupCitation.input.shape as Record<string, { description?: string }>;
    expect(risLookupCitation.description).toContain('An RIS ELI link');
    expect(shape.citation?.description).toContain('https://www.ris.bka.gv.at/eli/');
    expect(shape.kind?.description).toContain('only auto reads an RIS ELI link');
    expect(shape.in_force_as_of?.description).toContain('Not applied to an ELI');
    expect(shape.state?.description).toContain('Not applied to an ELI');
    expect(UNCLASSIFIED('x')).toContain("an RIS ELI link: 'https://www.ris.bka.gv.at/eli/");
  });
});

describe('risLookupCitation — the ELI read stays linear in the citation length (#110)', () => {
  it.each([
    [
      'a digit run in a consolidated ELI’s document number',
      (n: number) => `https://www.ris.bka.gv.at/eli/bgbl/1974/60/P75/NOR${'1'.repeat(n)}`,
    ],
    [
      'a digit run in a gazette ELI’s number',
      (n: number) => `https://www.ris.bka.gv.at/eli/bgbl/II/2026/${'1'.repeat(n)}/20261103`,
    ],
    [
      'repeated ELI path segments',
      (n: number) => `https://www.ris.bka.gv.at/eli/${'bgbl/'.repeat(Math.floor(n / 5))}x`,
    ],
    [
      'repeated section cites in an ELI path before a line break',
      (n: number) => `https://www.ris.bka.gv.at/eli/${'§1 x'.repeat(Math.floor(n / 4))}\ny`,
    ],
    [
      'line breaks throughout an ELI path',
      (n: number) => `https://www.ris.bka.gv.at/eli/${'  \r\n'.repeat(Math.floor(n / 4))}NOR1`,
    ],
    [
      'a digit run in a schemeless ELI’s document number',
      (n: number) => `www.ris.bka.gv.at/eli/bgbl/1974/60/P75/NOR${'1'.repeat(n)}`,
    ],
    // A refused path that spells a gazette cite goes on to the cite classifier.
    [
      'a digit run in a date-less gazette ELI’s number',
      (n: number) => `https://www.ris.bka.gv.at/eli/bgbl/II/2026/${'1'.repeat(n)}`,
    ],
    [
      'a digit run ending a gazette ELI’s number in a letter',
      (n: number) => `https://www.ris.bka.gv.at/eli/bgbl/II/2026/${'1'.repeat(n)}x`,
    ],
    [
      'repeated section cites after a gazette ELI before a line break',
      (n: number) =>
        `https://www.ris.bka.gv.at/eli/bgbl/II/2026/317/${'§1 x'.repeat(Math.floor(n / 4))}\ny`,
    ],
    [
      'line breaks throughout after a gazette ELI',
      (n: number) =>
        `https://www.ris.bka.gv.at/eli/lgbl/SA/2026/103/${'  \r\n'.repeat(Math.floor(n / 4))}x`,
    ],
    // A path is classified only when every later segment is all digits or all letters.
    [
      'a digit run in the number of a gazette ELI without a part',
      (n: number) => `https://www.ris.bka.gv.at/eli/bgbl/1974/${'1'.repeat(n)}`,
    ],
    [
      'a digit run ending in a letter after a gazette ELI without a part',
      (n: number) => `https://www.ris.bka.gv.at/eli/bgbl/1974/60/${'1'.repeat(n)}x`,
    ],
    [
      'repeated section cites after a gazette ELI without a part before a line break',
      (n: number) =>
        `https://www.ris.bka.gv.at/eli/bgbl/1974/60/${'§1 x'.repeat(Math.floor(n / 4))}\ny`,
    ],
    [
      'line breaks throughout after a gazette ELI without a part',
      (n: number) =>
        `https://www.ris.bka.gv.at/eli/stgbl/1945/1/${'  \r\n'.repeat(Math.floor(n / 4))}de`,
    ],
  ])('%s', { timeout: 0 }, async (_shape, build) => {
    searchLegislation.mockResolvedValue(zeroHits());
    searchGazette.mockResolvedValue(zeroHits());
    await expectLinearResolution(build, {});
  });

  it.each([
    [
      'repeated segments after a gazette ELI',
      (n: number) =>
        `https://www.ris.bka.gv.at/eli/bgbl/II/2026/317/${'de/'.repeat(Math.floor(n / 3))}`,
    ],
    [
      'repeated digit segments before a mixed one after a state gazette ELI',
      (n: number) =>
        `https://ogd.ris.bka.gv.at/eli/lgbl/SA/2026/103/${'19/'.repeat(Math.floor(n / 3))}x1`,
    ],
    [
      'repeated letter segments after a gazette ELI without a part',
      (n: number) =>
        `https://www.ris.bka.gv.at/eli/rgbl/1868/33/${'de/'.repeat(Math.floor(n / 3))}`,
    ],
    [
      'repeated digit segments before a mixed one after a gazette ELI without a part',
      (n: number) =>
        `https://www.ris.bka.gv.at/eli/bgbl/1974/60/${'19/'.repeat(Math.floor(n / 3))}x1`,
    ],
  ])('%s', { timeout: 0 }, async (_shape, build) => {
    searchLegislation.mockResolvedValue(zeroHits());
    searchGazette.mockResolvedValue(zeroHits());
    await expectLinearResolution(build, {}, 1_250);
  });
});

describe('risLookupCitation — kind override', () => {
  it('honors an explicit kind: forcing norm on a case-number-shaped citation takes the norm branch instead of auto-classifying it as case_number', async () => {
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const input = risLookupCitation.input.parse({ citation: 'Ro 2026/03/0016', kind: 'norm' });
    const result = await risLookupCitation.handler(input, ctx);

    expect(result).toEqual({
      found: false,
      kind: 'norm',
      guidance: UNREADABLE_NORM('Ro 2026/03/0016'),
    });
    // Auto-classification would have routed "Ro 2026/03/0016" to case_number (court vwgh) —
    // the forced kind: 'norm' must bypass that entirely, calling neither search method.
    expect(searchCaseLaw).not.toHaveBeenCalled();
    expect(searchLegislation).not.toHaveBeenCalled();
  });
});

// The fold itself is swept across every state parameter in _shared.test.ts; this pins that the
// folded code is the state hint the routed search receives on the wire path.
describe('risLookupCitation — state names in the state hint (#58)', () => {
  it.each([
    ['Wien', 'wien'],
    ['Vienna', 'wien'],
    ['Oberösterreich', 'oberoesterreich'],
  ])('routes a norm to the consolidated law of the state named %j (%s)', async (state, code) => {
    searchLegislation.mockResolvedValue(zeroHits());
    const result = await runToolContract(risLookupCitation, { citation: '§ 16 ABGB', state });
    expect(result.isError).not.toBe(true);
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      application: 'LrKons',
      state: code,
    });
  });
});

/** Auto-classify one citation against zero-hit pages; return the result and each court probed. */
async function probedCourts(input: Record<string, unknown>) {
  searchCaseLaw.mockResolvedValue(zeroHits());
  const ctx = createMockContext({ errors: risLookupCitation.errors });
  const result = await risLookupCitation.handler(risLookupCitation.input.parse(input), ctx);
  const courts = [
    ...new Set(searchCaseLaw.mock.calls.map(([params]) => (params as { court: string }).court)),
  ];
  return { courts, result };
}

describe('risLookupCitation — each court’s own Geschäftszahl formats detect that court (#49)', () => {
  /*
   * Every row is a Geschäftszahl as ris_search_case_law returns it in case_numbers, and each
   * resolves when its court is passed explicitly — detection is what has to find it.
   */
  it.each([
    ['G13/2025', 'vfgh'],
    ['E151/2026', 'vfgh'],
    ['WIII1/2026', 'vfgh'],
    ['E3811/2025', 'vfgh'],
    ['Fr 2026/04/0013', 'vwgh'],
    ['AW 2010/10/0040', 'vwgh'],
    ['2006/01/0488', 'vwgh'],
    // A two-digit-year VwGH number, the form ris_search_case_law and ris_track_changes return.
    ['83/16/0049', 'vwgh'],
    ['I413 2345386-1', 'bvwg'],
    ['E 301/18/2026.019/006', 'lvwg'],
    ['VGW-101/070/875/2026', 'lvwg'],
    ['LVwG 47.14-2930/2026-8', 'lvwg'],
    ['KLVwG-1709/6/2026', 'lvwg'],
    ['405-10/1827/1/2-2026', 'lvwg'],
  ])('"%s" detects %s', async (citation, court) => {
    const { courts, result } = await probedCourts({ citation });
    expect(result.kind).toBe('case_number');
    expect(courts).toEqual([court]);
    expect(searchCaseLaw.mock.calls[0]?.[0]).toEqual({
      caseNumber: citation,
      court,
      pageSize: 100,
    });
  });

  it.each([
    ['G 287/2022', ['vfgh']],
    ['Ro 2026/03/0016', ['vwgh']],
    ['Ra 2025/07/0289', ['vwgh']],
    ['14Os49/26a', ['justiz']],
    ['6 Ob 236/23h', ['justiz']],
    ['W122 2312999-1', ['bvwg']],
    ['L515 2000000-1', ['bvwg']],
    ['G307 2000000-1', ['bvwg']],
    ['LVwG-AV-757/001-2026', ['lvwg']],
    ['2026-0.092.118', ['dsk', 'dok']],
    ['B10-PVAB/25', ['pvak']],
    ['B-GBK II/307/26', ['gbk']],
    ['VKS-961040/13', ['verg']],
    ['2026-0.074.605/UPTS/Grüne', ['upts']],
  ])('"%s" still detects %o', async (citation, expected) => {
    const { courts } = await probedCourts({ citation });
    expect(courts).toEqual(expected);
  });

  // RIS matches a Justiz Geschäftszahl in any letter case, and an uppercase check letter is how
  // some citations print it.
  it.each(['6Ob236/23H', '14Os49/26A'])(
    '"%s", its check letter uppercase, detects justiz and is searched as written',
    async (citation) => {
      const { courts, result } = await probedCourts({ citation });
      expect(result.kind).toBe('case_number');
      expect(courts).toEqual(['justiz']);
      expect(searchCaseLaw.mock.calls[0]?.[0]).toEqual({
        caseNumber: citation,
        court: 'justiz',
        pageSize: 100,
      });
    },
  );

  it('"6Ob236/23H" resolves to the decision text "6Ob236/23h" does', async () => {
    const result = await resolveAgainst(searchCaseLaw, 'search-justiz-6ob236-23h-both.json', {
      citation: '6Ob236/23H',
    });
    expect(result.found).toBe(true);
    expect(documentNumberOf(result)).toBe('JJT_20240221_OGH0002_0060OB00236_23H0000_000');
  });

  it.each([{ citation: 'W213-2337298-1' }, { citation: 'W213-2337298-1', court: 'bvwg' }])(
    'detects a hyphenated BVwG number and searches the spaced form RIS stores: %o',
    async (input) => {
      const result = await resolveAgainst(searchCaseLaw, 'search-bvwg-w213-2337298-1.json', input);
      expect(searchCaseLaw).toHaveBeenCalledTimes(1);
      expect(searchCaseLaw.mock.calls[0]?.[0]).toEqual({
        caseNumber: 'W213 2337298-1',
        court: 'bvwg',
        pageSize: 100,
      });
      expect(documentNumberOf(result)).toBe('BVWGT_20261014_W213_2337298_1_00');
      expect(result.resolution_note).toBe(
        'Resolved via ris_search_case_law (Bvwg) — Geschäftszahl "W213 2337298-1".',
      );
    },
  );
});

describe('risLookupCitation — a leading court name sets the court (#50)', () => {
  it('"VfGH G 13/2025" searches Vfgh for "G 13/2025" and resolves to the decision text', async () => {
    const result = await resolveAgainst(searchCaseLaw, 'search-vfgh-g13-2025-both.json', {
      citation: 'VfGH G 13/2025',
    });
    expect(searchCaseLaw).toHaveBeenCalledTimes(1);
    expect(searchCaseLaw.mock.calls[0]?.[0]).toEqual({
      caseNumber: 'G 13/2025',
      court: 'vfgh',
      pageSize: 100,
    });
    expect(result.found).toBe(true);
    expect(result.kind).toBe('case_number');
    expect(documentNumberOf(result)).toBe('JFT_20260928_25G00013_00');
    expect(result.resolution_note).toBe(
      'Resolved via ris_search_case_law (Vfgh) — Geschäftszahl "G 13/2025". 1 more matched — list them with ris_search_case_law court: vfgh, case_number: "G 13/2025".',
    );
    const text = (risLookupCitation.format!(result)[0] as { type: 'text'; text: string }).text;
    expectRecordRendered(text, result.record!);
  });

  it('"OGH 6 Ob 236/23h" resolves to the OGH decision text', async () => {
    const result = await resolveAgainst(searchCaseLaw, 'search-justiz-6ob236-23h-both.json', {
      citation: 'OGH 6 Ob 236/23h',
    });
    expect(searchCaseLaw.mock.calls[0]?.[0]).toEqual({
      caseNumber: '6 Ob 236/23h',
      court: 'justiz',
      pageSize: 100,
    });
    expect(documentNumberOf(result)).toBe('JJT_20240221_OGH0002_0060OB00236_23H0000_000');
  });

  it('"VwGH Ra 2025/07/0289" resolves to the VwGH decision text', async () => {
    const result = await resolveAgainst(searchCaseLaw, 'search-vwgh-ra-2025-07-0289-both.json', {
      citation: 'VwGH Ra 2025/07/0289',
    });
    expect(searchCaseLaw.mock.calls[0]?.[0]).toMatchObject({
      caseNumber: 'Ra 2025/07/0289',
      court: 'vwgh',
    });
    expect(documentNumberOf(result)).toBe('JWT_2025070289_20260921L00');
  });

  it.each([
    ['vfgh G 13/2025', 'vfgh', 'G 13/2025'],
    ['BVWG W213 2337298-1', 'bvwg', 'W213 2337298-1'],
    ['BVwG  W213 2337298-1', 'bvwg', 'W213 2337298-1'],
    ['DSB 2026-0.690.562', 'dsk', '2026-0.690.562'],
    ['ogh 14Os49/26a', 'justiz', '14Os49/26a'],
  ])('"%s" probes only %s for "%s"', async (citation, court, caseNumber) => {
    const { courts, result } = await probedCourts({ citation });
    expect(result.kind).toBe('case_number');
    expect(courts).toEqual([court]);
    expect(searchCaseLaw.mock.calls[0]?.[0]).toMatchObject({ caseNumber });
    expect(result.guidance).toBe(
      `No decision for '${caseNumber}' in ${court === 'justiz' ? 'Justiz' : court === 'dsk' ? 'Dsk' : court === 'bvwg' ? 'Bvwg' : 'Vfgh'}. Pass court explicitly if known — Geschäftszahl format examples per court: ris_list_reference topic courts. Note Justiz carries selected decisions only. Keyword fallback: ris_search_case_law with query.`,
    );
  });

  it('keeps "LVwG " as part of a Steiermark number rather than a prefix', async () => {
    const { courts } = await probedCourts({ citation: 'LVwG 47.14-2930/2026-8' });
    expect(courts).toEqual(['lvwg']);
    expect(searchCaseLaw.mock.calls[0]?.[0]).toMatchObject({
      caseNumber: 'LVwG 47.14-2930/2026-8',
    });
  });

  it('an explicit court hint wins over the prefix', async () => {
    const { courts } = await probedCourts({ citation: 'VfGH G 13/2025', court: 'vwgh' });
    expect(courts).toEqual(['vwgh']);
    expect(searchCaseLaw.mock.calls[0]?.[0]).toMatchObject({ caseNumber: 'G 13/2025' });
  });

  it('strips the prefix under a forced kind: case_number too', async () => {
    const { courts } = await probedCourts({ citation: 'OGH 6 Ob 236/23h', kind: 'case_number' });
    expect(courts).toEqual(['justiz']);
    expect(searchCaseLaw.mock.calls[0]?.[0]).toMatchObject({ caseNumber: '6 Ob 236/23h' });
  });

  /*
   * A court name in front of a law, not a Geschäftszahl: no digits joined by "/" or "-" follow
   * it. These auto-classified as norm citations before the prefix existed and still do.
   */
  it.each([
    ['VwGH Gesetz', { title: 'VwGH Gesetz' }],
    ['OGH Geo', { title: 'OGH Geo' }],
    [
      'VfGH Art 140 B-VG',
      { title: 'VfGH', sectionFrom: '140', sectionTo: '140', sectionType: 'Artikel' },
    ],
  ])('"%s" stays a norm citation', async (citation, params) => {
    searchLegislation.mockResolvedValue(zeroHits());
    const result = await risLookupCitation.handler(
      risLookupCitation.input.parse({ citation }),
      createMockContext({ errors: risLookupCitation.errors }),
    );
    expect(result.kind).toBe('norm');
    expect(searchCaseLaw).not.toHaveBeenCalled();
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      application: 'BrKons',
      ...params,
    });
  });
});

describe('risLookupCitation — an ECLI resolves through a full-text search of its court (#50)', () => {
  it('"ECLI:AT:VFGH:2026:G13.2025" resolves to the decision text that carries it', async () => {
    const result = await resolveAgainst(searchCaseLaw, 'search-ecli-vfgh-g13-2025.json', {
      citation: 'ECLI:AT:VFGH:2026:G13.2025',
    });
    expect(searchCaseLaw).toHaveBeenCalledTimes(1);
    expect(searchCaseLaw.mock.calls[0]?.[0]).toEqual({
      court: 'vfgh',
      pageSize: 100,
      query: '"ECLI:AT:VFGH:2026:G13.2025"',
    });
    expect(result.found).toBe(true);
    expect(result.kind).toBe('case_number');
    expect(documentNumberOf(result)).toBe('JFT_20260928_25G00013_00');
    expect(result.record).toMatchObject({ ecli: 'ECLI:AT:VFGH:2026:G13.2025' });
    expect(result.alternatives_count).toBe(1);
    expect(result.resolution_note).toBe(
      'Resolved via ris_search_case_law (Vfgh) — ECLI "ECLI:AT:VFGH:2026:G13.2025". 1 more matched — list them with ris_search_case_law court: vfgh, query: "\\"ECLI:AT:VFGH:2026:G13.2025\\"".',
    );
    const text = (risLookupCitation.format!(result)[0] as { type: 'text'; text: string }).text;
    expectRecordRendered(text, result.record!);
    expect(text).toContain('**alternatives_count**: 1');
  });

  it('prefers the decision text when RIS lists the Rechtssatz that shares its ECLI first', async () => {
    const base = page('search-ecli-vfgh-g13-2025.json');
    searchCaseLaw.mockResolvedValue({ ...base, hits: [...base.hits].reverse() });
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const result = await risLookupCitation.handler(
      risLookupCitation.input.parse({ citation: 'ECLI:AT:VFGH:2026:G13.2025' }),
      ctx,
    );
    expect(documentNumberOf(result)).toBe('JFT_20260928_25G00013_00');
  });

  it.each([
    [
      'ECLI:AT:OGH0002:2024:0060OB00236.23H.0221.000',
      'search-ecli-ogh-6ob236-23h.json',
      'justiz',
      'JJT_20240221_OGH0002_0060OB00236_23H0000_000',
    ],
    [
      'ECLI:AT:BVWG:2026:W213.2337298.1.00',
      'search-ecli-bvwg-w213-2337298-1.json',
      'bvwg',
      'BVWGT_20261014_W213_2337298_1_00',
    ],
    [
      'ECLI:AT:VWGH:2026:RA2025070289.L00',
      'search-ecli-vwgh-ra-2025-07-0289.json',
      'vwgh',
      'JWT_2025070289_20260921L00',
    ],
    [
      'ecli:at:vfgh:2026:g13.2025',
      'search-ecli-vfgh-g13-2025.json',
      'vfgh',
      'JFT_20260928_25G00013_00',
    ],
  ])('"%s" resolves via %s', async (citation, name, court, expected) => {
    const result = await resolveAgainst(searchCaseLaw, name, { citation });
    expect(searchCaseLaw.mock.calls[0]?.[0]).toMatchObject({ court });
    expect(result.found).toBe(true);
    expect(documentNumberOf(result)).toBe(expected);
  });

  // The record is ris_search_case_law's: a Justiz decision text carries the journals reporting
  // it as reported_in and its Fachgebiete as subject_areas, and no norm_index (#115, #116).
  it('a resolved Justiz decision text carries reported_in and subject_areas, no norm_index, on both surfaces', async () => {
    const result = await resolveAgainst(searchCaseLaw, 'search-ecli-ogh-6ob236-23h.json', {
      citation: 'ECLI:AT:OGH0002:2024:0060OB00236.23H.0221.000',
    });
    expect(result.record).toMatchObject({
      reported_in: expect.stringContaining('= SZ 2024/16'),
      subject_areas: ['Datenschutzrecht', 'Persönlichkeitsschutzrecht', 'Zivilverfahrensrecht'],
    });
    expect(result.record).not.toHaveProperty('norm_index');
    const text = (risLookupCitation.format!(result)[0] as { type: 'text'; text: string }).text;
    expect(text).toContain('**reported_in**:');
    expect(text).toContain('**subject_areas**:');
    expect(text).not.toContain('norm_index');
  });

  it.each([
    ['ECLI:AT:LVWGNI:2026:LVwG.S.1023.001.2026', 'lvwg'],
    ['ECLI:AT:DSB:2026:2026.0.690.562', 'dsk'],
    // The Parlamentarisches Datenschutzkomitee decides in the Dsk application under its own segment.
    ['ECLI:AT:PDK:2026:2026.0.092.118', 'dsk'],
    ['ECLI:AT:PVAB:2026:B5.PVAB.26', 'pvak'],
    ['ECLI:AT:OLG0009:2025:0330BS00012.25X.0213.000', 'justiz'],
    ['ECLI:AT:LG00003:2026:03400R00058.26W.0805.000', 'justiz'],
    ['ECLI:AT:BG00320:2013:00600C00618.13P.0807.000', 'justiz'],
  ])('maps the court segment of "%s" to %s', async (citation, court) => {
    const { courts } = await probedCourts({ citation });
    expect(courts).toEqual([court]);
  });

  it('a fabricated ECLI returns found:false naming the court searched', async () => {
    const { result } = await probedCourts({ citation: 'ECLI:AT:VFGH:2026:G99999.2025' });
    expect(result).toEqual({
      found: false,
      kind: 'case_number',
      guidance:
        "No decision in Vfgh carries ECLI 'ECLI:AT:VFGH:2026:G99999.2025' — a full-text search for it found no document with that identifier. Verify the ECLI against the cite, or resolve the decision by its Geschäftszahl with court: vfgh. Keyword fallback: ris_search_case_law court: vfgh with query.",
    });
    const text = (risLookupCitation.format!(result)[0] as { type: 'text'; text: string }).text;
    expect(text).toContain(result.guidance);
  });

  it('never picks a hit that only mentions the ECLI — its own ecli has to equal the cite', async () => {
    // The joined VfGH page carries other decisions' ECLIs, the shape of a page whose texts
    // quote the cited ECLI without being that decision.
    const result = await resolveAgainst(searchCaseLaw, 'search-vfgh-gz-joined.json', {
      citation: 'ECLI:AT:VFGH:2026:G13.2025',
    });
    expect(result.found).toBe(false);
    expect(result.record).toBeUndefined();
  });

  it('an unmapped court segment returns found:false listing the mapped ones, with no search', async () => {
    const { result } = await probedCourts({ citation: 'ECLI:AT:UVS:2012:1' });
    expect(searchCaseLaw).not.toHaveBeenCalled();
    expect(result).toEqual({
      found: false,
      kind: 'case_number',
      guidance:
        "No court this lookup knows uses the ECLI court segment 'UVS' in 'ECLI:AT:UVS:2012:1'. Mapped segments: VFGH, VWGH, OGH/OLG/LG/BG with a court number (Justiz), BVWG, LVWG with a state code (LVWGNI), DSB, PDK, PVAB. Pass court to search that court for the ECLI.",
    });
  });

  it('an unmapped segment with a court hint searches the hinted court', async () => {
    const { courts } = await probedCourts({ citation: 'ECLI:AT:ASG0001:2026:1', court: 'justiz' });
    expect(courts).toEqual(['justiz']);
    expect(searchCaseLaw.mock.calls[0]?.[0]).toMatchObject({ query: '"ECLI:AT:ASG0001:2026:1"' });
  });

  it('a mapped segment outranks a conflicting court hint', async () => {
    const { courts } = await probedCourts({
      citation: 'ECLI:AT:VFGH:2026:G13.2025',
      court: 'vwgh',
    });
    expect(courts).toEqual(['vfgh']);
  });

  it('a non-Austrian ECLI returns found:false with no search', async () => {
    const { result } = await probedCourts({ citation: 'ECLI:EU:C:2014:317' });
    expect(searchCaseLaw).not.toHaveBeenCalled();
    expect(result).toEqual({
      found: false,
      kind: 'case_number',
      guidance:
        "'ECLI:EU:C:2014:317' is not an Austrian ECLI — RIS carries Austrian decisions only, so an ECLI resolves here when it starts 'ECLI:AT:'.",
    });
  });

  it.each([
    ['ECLI:AT:VFGH'],
    ['ECLI:AT:VFGH:26:G13.2025'],
    ['ECLI:AT::2026:G13.2025'],
    ['ECLI:', 'ECLI'],
    ['ECLI'],
  ])(
    'a malformed ECLI "%s" returns found:false with the expected shape, with no search',
    async (citation, read = citation) => {
      const { result } = await probedCourts({ citation });
      expect(searchCaseLaw).not.toHaveBeenCalled();
      expect(result).toEqual({
        found: false,
        kind: 'case_number',
        guidance: `Could not read an ECLI from '${read}'. An Austrian ECLI has five colon-separated parts — 'ECLI:AT:VFGH:2026:G13.2025': country, court, decision year, and the court's own identifier. Formats: ris_list_reference topic citation_formats.`,
      });
    },
  );
});

describe('risLookupCitation — the mark ending the sentence a cite was copied from is dropped (#147)', () => {
  const ECLI = 'ECLI:AT:VFGH:2026:G13.2025';
  const ECLI_PAGE = 'search-ecli-vfgh-g13-2025.json';
  const ELI = 'https://www.ris.bka.gv.at/eli/bgbl/1974/60/P75/NOR12029618';

  /** What each service method was sent, without the context and budget. */
  const sent = () =>
    [searchCaseLaw, searchGazette, searchLegislation].flatMap((search) =>
      search.mock.calls.map(([params]) => params as object),
    );

  // One cite per route, each sent and answered as it is without the mark.
  it.each<[string, Record<string, unknown>]>([
    ['a Rechtssatz number', { citation: 'RS0022961' }],
    ['a Rechtssatz number with its Beisätze', { citation: 'RS0022961 [T3, T7]' }],
    ['a Rechtssatz number with its register', { citation: 'RIS-Justiz RS0022961' }],
    ['a Rechtssatz number, forced', { citation: 'RS0022961', kind: 'case_number' }],
    ['an ECLI', { citation: ECLI }],
    ['an ECLI, forced', { citation: ECLI, kind: 'case_number' }],
    ['an ELI', { citation: ELI }],
    ['an ELI without its scheme', { citation: ELI.slice('https://'.length) }],
    ['an ELI spelling a gazette cite', { citation: 'https://www.ris.bka.gv.at/eli/bgbl/1974/60' }],
    ['a bare law and year', { citation: 'AlVG 1977' }],
    ['a law after its section', { citation: '§ 28 VwGVG 2014' }],
    ['a law of a named state', { citation: 'Krnt JagdG 2000' }],
    ['a gazette cite', { citation: 'BGBl. I Nr. 165/1999' }],
    ['a collection cite', { citation: 'VfSlg 19.632/2012' }],
    ['a collection cite, forced', { citation: 'VfSlg 19.632/2012', kind: 'collection_number' }],
    ['a case number', { citation: 'E3174/2026 u.a' }],
    ['a VwGH Rechtssatz', { citation: 'Ra 2026/03/0027 RS 3' }],
    ['an EU act', { citation: 'DSGVO' }],
  ])('%s', async (_shape, input) => {
    const run = async (citation: string) => {
      for (const search of [searchCaseLaw, searchGazette, searchLegislation]) {
        search.mockReset();
        search.mockResolvedValue(zeroHits());
      }
      const result = await lookup({ ...input, citation, in_force_as_of: '2026-12-15' });
      return { result, sent: sent() };
    };
    const bare = await run(input.citation as string);
    expect(bare.result.kind).not.toBe('unknown');
    for (const mark of ['.', ',', ':', ';', '!', '?', '…', ' .', '...']) {
      expect(await run(`${input.citation as string}${mark}`), mark).toEqual(bare);
    }
  });

  // RIS's own `Normen` put a comma between a law and its provision ("AVG 1991, §42").
  it.each([
    ['VwGVG 2014, §28', 'VwGVG 2014 §28'],
    ['VwGVG 2014; §28', 'VwGVG 2014 §28'],
    ['VwGVG 2014 , §28', 'VwGVG 2014 §28'],
    ['Geo., §116', 'Geo §116'],
    ['EMRK, Art8', 'EMRK Art8'],
    ['Krnt JagdG 2000, §5', 'Krnt JagdG 2000 §5'],
    ['DSG, §1, §24', 'DSG §1, §24'],
    ['VStG 1991, §9, §44a, §45', 'VStG 1991 §9, §44a, §45'],
    ['B-VG, Art 7, Art 18', 'B-VG Art 7, Art 18'],
    ['VStG §9. AVG 1991, §42, §44', 'VStG §9. AVG 1991 §42, §44'],
    ['AVG 1991 idF BGBl. I Nr. 57/2018, §42, §44', 'AVG 1991 idF BGBl. I Nr. 57/2018 §42, §44'],
    ['§ 28 VwGVG 2014, idF BGBl. I Nr. 57/2018', '§ 28 VwGVG 2014 idF BGBl. I Nr. 57/2018'],
    ['VwGVG 2014, aF, §28', 'VwGVG 2014 aF §28'],
  ])('"%s" is searched and answered as "%s"', async (marked, plain) => {
    const run = async (citation: string) => {
      searchLegislation.mockReset();
      searchLegislation.mockResolvedValue(zeroHits());
      const result = await lookup({ citation, in_force_as_of: '2026-12-15' });
      return { result, sent: sent() };
    };
    const bare = await run(plain);
    expect(bare.sent.length).toBeGreaterThan(0);
    expect(await run(marked)).toEqual(bare);
  });

  // The comma joins provisions here, and none of them is a law.
  it.each([
    ['B-VG Art 7, Art 18', 'B-VG', '7', 'The entry also cites B-VG Art 18'],
    ['Art 5, Art 6, Art 7 B-VG', 'B-VG', '5', 'Art 6, Art 7'],
  ])('"%s" keeps its reading', async (citation, title, section, others) => {
    searchLegislation.mockResolvedValue(zeroHits());
    const result = await lookup({ citation });
    expect(sent()[0]).toMatchObject({ sectionFrom: section, sectionType: 'Artikel', title });
    if (others === undefined) expect(result.guidance).not.toContain('The entry also cites');
    else expect(result.guidance).toContain(others);
  });

  it('"VwGVG 2014, §28" resolves through the search without the year', async () => {
    searchLegislation
      .mockResolvedValueOnce(zeroHits())
      .mockResolvedValueOnce(page('search-brkons-vwgvg-section-28.json'));
    const result = await runToolContract(risLookupCitation, {
      citation: 'VwGVG 2014, §28',
      in_force_as_of: '2026-12-15',
    });
    expect(result.structuredContent).toMatchObject({
      found: true,
      record: { document_number: 'NOR40196850' },
      resolution_note:
        'Resolved via ris_search_legislation (BrKons) — title "VwGVG", § 28, in force 2026-12-15. Title "VwGVG 2014" matched nothing, so the year was dropped.',
    });
    expectSameOnBothSurfaces(result);
  });

  it('keeps reading an ELI a line break wraps', async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    await lookup({ citation: `${ELI.slice(0, 40)}\n${ELI.slice(40)}.` });
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({ query: 'NOR12029618' });
  });

  it('a cite of marks alone is still named in the answer', async () => {
    expect(await lookup({ citation: '...' })).toEqual({
      found: false,
      kind: 'unknown',
      guidance: UNCLASSIFIED('...'),
    });
  });

  /** The ECLI page with each hit's ECLI closed by a full stop, as some courts store theirs. */
  function storedWithStop(): RisSearchResult {
    const base = page(ECLI_PAGE);
    return {
      ...base,
      hits: base.hits.map(
        (hit) => ({ ...hit, metadata: { ...hit.metadata, ecli: `${ECLI}.` } }) as RisHit,
      ),
    };
  }

  it.each([[ECLI], [`${ECLI}.`]])(
    '"%s" resolves to the decision text whose stored ECLI ends in a full stop',
    async (citation) => {
      const base = storedWithStop();
      searchCaseLaw.mockResolvedValue({ ...base, hits: [...base.hits].reverse() });
      const result = await runToolContract(risLookupCitation, { citation });
      expect(searchCaseLaw.mock.calls[0]?.[0]).toMatchObject({ query: `"${ECLI}"` });
      expect(result.structuredContent).toMatchObject({
        found: true,
        record: { document_number: 'JFT_20260928_25G00013_00', ecli: `${ECLI}.` },
      });
      expectSameOnBothSurfaces(result);
    },
  );

  it.each([
    // RIS files it with the mark, and the citer left it out or the other way round.
    ['§ 6 DSG', 'DSG.'],
    ['§ 6 DSG.', 'DSG'],
    ['DSG, §6', 'DSG'],
    ['§ 6 Bundesstrassen- Mautgesetz', 'Bundesstraßen-Mautgesetz'],
  ])('"%s" is the law RIS files as "%s", ahead of another title match', async (citation, filed) => {
    const base = page('search-brkons-dsg-section-6.json');
    const [own, ...others] = base.hits;
    const named = (hit: RisHit, abbreviation: string) =>
      ({ ...hit, metadata: { ...hit.metadata, abbreviation } }) as RisHit;
    searchLegislation.mockResolvedValue({
      ...base,
      hits: [
        named({ ...own!, documentNumber: 'OTHER' }, 'XDSG'),
        ...others.map((hit) => named(hit, 'XDSG')),
        named(own!, filed),
      ],
    });
    expect(documentNumberOf(await lookup({ citation }))).toBe(own!.documentNumber);
  });
});

describe('risLookupCitation — a Rechtssatz number resolves through one Justiz search (#104)', () => {
  /*
   * Each fixture is the live page for that Rechtssatznummer (captured 2026-11-09, both Dokumenttyp
   * flags, one hit each). RS numbers the OGH's headnotes; the OLGs and LGs number theirs with
   * their own prefix (RW for OLG Wien, RLI for LG Linz).
   */
  const RS0022961 = 'search-justiz-rs0022961.json';
  const NOTE = 'Resolved via ris_search_case_law (Justiz) — Rechtssatznummer "RS0022961".';
  const bracketNote = (bracket: string) =>
    `${NOTE} The bracket ${bracket} was not searched: a T number counts a Beisatz added inside this Rechtssatz, not a document of its own.`;
  const MISS =
    'No Rechtssatz in Justiz carries Rechtssatznummer "RS9999990" — verify the number against the cite. Keyword fallback, which lists the decisions citing it: ris_search_case_law court: justiz, query: "RS9999990".';

  it.each([
    ['RS0022961', NOTE],
    ['RIS-Justiz RS0022961', NOTE],
    ['RIS-Justiz RS0022961 [T3]', bracketNote('[T3]')],
    ['RS0022961 [T3, T7]', bracketNote('[T3, T7]')],
  ])('"%s" resolves to the OGH Rechtssatz in one request', async (citation, note) => {
    const result = await resolveAgainst(searchCaseLaw, RS0022961, { citation });
    expect(searchCaseLaw).toHaveBeenCalledTimes(1);
    expect(searchCaseLaw.mock.calls[0]?.[0]).toEqual({
      court: 'justiz',
      rechtssatzNumber: 'RS0022961',
    });
    expect(result).toEqual({
      found: true,
      kind: 'case_number',
      record: toCaseLawRecord(page(RS0022961).hits[0]!, 'Justiz'),
      resolution_note: note,
    });
    expect(documentNumberOf(result)).toBe('JJR_19590311_OGH0002_0010OB00066_5900000_001');
  });

  it.each([
    ['RW0001127', 'search-justiz-rw0001127.json', 'JJR_20251021_OLG0009_00100R00132_25A0000_000'],
    ['RLI0000012', 'search-justiz-rli0000012.json', 'JJR_19980617_LG00458_01100R00228_98W0000_002'],
  ])(
    'an OLG or LG headnote number "%s" resolves the same way',
    async (citation, name, documentNumber) => {
      const result = await resolveAgainst(searchCaseLaw, name, { citation });
      expect(searchCaseLaw.mock.calls).toEqual([
        [{ court: 'justiz', rechtssatzNumber: citation }, expect.anything(), expect.anything()],
      ]);
      expect(result.found).toBe(true);
      expect(result.kind).toBe('case_number');
      expect(documentNumberOf(result)).toBe(documentNumber);
    },
  );

  it.each([
    ['a court hint for another court', { citation: 'RS0022961', court: 'vwgh' }],
    ['a forced case_number kind', { citation: 'RIS-Justiz RS0022961', kind: 'case_number' }],
    ['a lowercase number', { citation: 'rs0022961' }],
  ])('%s still sends the one Justiz search, number uppercased', async (_case, input) => {
    const result = await resolveAgainst(searchCaseLaw, RS0022961, input);
    expect(searchCaseLaw).toHaveBeenCalledTimes(1);
    expect(searchCaseLaw.mock.calls[0]?.[0]).toEqual({
      court: 'justiz',
      rechtssatzNumber: 'RS0022961',
    });
    expect(result.found).toBe(true);
    expect(result.resolution_note).toBe(NOTE);
  });

  it('reaches the wire as one Judikatur request: Justiz, Rechtssatznummer, both Dokumenttyp flags', async () => {
    const actual = await vi.importActual<typeof import('@/services/ris/ris-service.js')>(
      '@/services/ris/ris-service.js',
    );
    const realService = new actual.RisService('ris-austria-mcp-server/test');
    const fetchMock = vi.fn((_url: unknown) =>
      Promise.resolve(new Response(JSON.stringify(fixture(RS0022961)))),
    );
    vi.stubGlobal('fetch', fetchMock);
    searchCaseLaw.mockImplementation((params, ctx, budget) =>
      realService.searchCaseLaw(params, ctx, budget),
    );
    try {
      const result = await lookup({ citation: 'RIS-Justiz RS0022961 [T3]' });
      expect(result.found).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = new URL(String(fetchMock.mock.calls[0]?.[0]));
    expect(url.pathname).toMatch(/\/Judikatur$/);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      Applikation: 'Justiz',
      'Dokumenttyp.SucheInEntscheidungstexten': 'true',
      'Dokumenttyp.SucheInRechtssaetzen': 'true',
      Rechtssatznummer: 'RS0022961',
    });
  });

  it('a number RIS does not hold returns found: false with the Rechtssatz guidance, not a legislation retry', async () => {
    const { courts, result } = await probedCourts({ citation: 'RS9999990' });
    expect(courts).toEqual(['justiz']);
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(result).toEqual({ found: false, kind: 'case_number', guidance: MISS });
    // The guidance's search is a call the caller can make as written.
    const recipe = /ris_search_case_law (court: justiz), query: ("[^"]+")\.$/.exec(MISS);
    expect(
      risSearchCaseLaw.input.parse({ court: 'justiz', query: JSON.parse(recipe![2]!) }),
    ).toMatchObject({ court: 'justiz', query: 'RS9999990' });
  });

  it('renders the resolution and the miss on both surfaces', async () => {
    searchCaseLaw.mockResolvedValue(page(RS0022961));
    const found = await runToolContract(risLookupCitation, { citation: 'RS0022961 [T3, T7]' });
    expect(found.structuredContent).toMatchObject({
      found: true,
      kind: 'case_number',
      resolution_note: bracketNote('[T3, T7]'),
    });
    const record = (found.structuredContent as { record: object }).record;
    expectRecordRendered(contentText(found), record);
    expect(readCommonMark(contentText(found))).toContain(
      `⟨strong⟩resolution_note⟨/strong⟩: ${bracketNote('[T3, T7]')}`,
    );

    searchCaseLaw.mockResolvedValue(zeroHits());
    const missed = await runToolContract(risLookupCitation, { citation: 'RS9999990' });
    expect(missed.structuredContent).toEqual({ found: false, kind: 'case_number', guidance: MISS });
    expect(readCommonMark(contentText(missed))).toBe(
      `⟨strong⟩found⟨/strong⟩: false\n⟨strong⟩kind⟨/strong⟩: case_number\n\n${MISS}`,
    );
  });

  it.each([
    // Not the form: a VwGH ordinal after the number names that decision's Rechtssatz (#113), not a Justiz one.
    ['Ra 2024/03/0029 RS 3', 'case_number'],
    ['RS0022961 mwN', 'unknown'],
    ['RS00229610', 'unknown'],
    ['RSXYZ0022961', 'unknown'],
  ])('"%s" is not read as a Rechtssatz number (kind %s)', async (citation, kind) => {
    const { result } = await probedCourts({ citation });
    expect(result.kind).toBe(kind);
    for (const [params] of searchCaseLaw.mock.calls) {
      expect(params).not.toHaveProperty('rechtssatzNumber');
    }
  });

  it('names the form in the description, the citation field, and citation_formats', () => {
    const caseNumber = RIS_CITATION_FORMATS.find((format) => format.kind === 'case_number');
    for (const surface of [
      risLookupCitation.description,
      risLookupCitation.input.shape.citation.description ?? '',
      caseNumber?.description ?? '',
    ]) {
      expect(surface).toContain('RS0022961');
    }
    expect(caseNumber?.examples).toContain('RIS-Justiz RS0022961 [T3]');
    expect(caseNumber?.resolvesVia).toContain('Rechtssatznummer');
  });
});

describe('risLookupCitation — a VwGH Rechtssatz cited by case number and ordinal (#113)', () => {
  /*
   * The page is the live Geschäftszahl search for Ra 2023/21/0160 (captured 2026-11-29, both
   * Dokumenttyp flags): the decision text, then Rechtssätze 1–6 by Vwgh.Rechtssatznummer. Their
   * ECLIs run another sequence — RS 3 carries ECLI …L02, RS 4 …L03 — so a pick by ECLI number
   * resolves the wrong headnote.
   */
  const RA_2023_21_0160 = 'search-vwgh-ra-2023-21-0160-both.json';
  const RS3 = 'JWR_2023210160_20251218L03';
  const SEARCHED = { caseNumber: 'Ra 2023/21/0160', court: 'vwgh', pageSize: 100 };
  const NOTE = (ordinal: string) =>
    `Resolved via ris_search_case_law (Vwgh) — Geschäftszahl "Ra 2023/21/0160", then the Rechtssatz whose rechtssatz_ordinal is ${ordinal}.`;
  const ORDINAL_MISS = (cited: string, ordinals: string) =>
    `No Rechtssatz ${cited} in VwGH decision 'Ra 2023/21/0160' — its Rechtssätze by rechtssatz_ordinal are ${ordinals}. Verify the ordinal against the cite; list them with ris_search_case_law court: vwgh, case_number: "Ra 2023/21/0160", decision_type: headnote.`;
  const NO_RECHTSSATZ =
    "VwGH decision 'Ra 2023/21/0160' has no Rechtssatz in RIS, so there is no RS 1 to resolve. Verify the Geschäftszahl against the cite, or cite 'Ra 2023/21/0160' alone for its decision text.";
  const CASE_MISS =
    "No decision for 'Ra 2023/21/0160' in Vwgh. Pass court explicitly if known — Geschäftszahl format examples per court: ris_list_reference topic courts. Note Justiz carries selected decisions only. Keyword fallback: ris_search_case_law with query.";
  const PARAGRAPH_NOTE = (paragraph: string) =>
    `Resolved via ris_search_case_law (Vwgh) — Geschäftszahl "Ra 2023/21/0160". The paragraph number ${paragraph} was not searched: it points inside the decision text, not to a document of its own. 6 more matched — list them with ris_search_case_law court: vwgh, case_number: "Ra 2023/21/0160".`;
  const hitOf = (documentNumber: string) =>
    page(RA_2023_21_0160).hits.find((hit) => hit.documentNumber === documentNumber)!;

  it.each([
    { citation: 'Ra 2023/21/0160 RS 3' },
    { citation: 'Ra 2023/21/0160, RS 3' },
    { citation: 'VwGH Ra 2023/21/0160 RS3' },
    { citation: 'Ra 2023/21/0160 Rechtssatz 3' },
    { citation: 'Ra 2023/21/0160 Rs. 3' },
    { citation: 'Ra 2023/21/0160 RS 3;' },
    { citation: 'Ra 2023/21/0160 RS 3.' },
    { citation: 'Ra 2023/21/0160 RS 3', court: 'vwgh', kind: 'case_number' },
  ])('%o resolves to RS 3 of that decision in one request', async (input) => {
    const result = await resolveAgainst(searchCaseLaw, RA_2023_21_0160, input);
    expect(searchCaseLaw.mock.calls).toEqual([[SEARCHED, expect.anything(), expect.anything()]]);
    expect(result).toEqual({
      found: true,
      kind: 'case_number',
      record: toCaseLawRecord(hitOf(RS3), 'Vwgh'),
      resolution_note: NOTE('3'),
    });
    expect(result).not.toHaveProperty('alternatives_count');
    // The record names the ordinal it was picked by, beside an ECLI whose number is another.
    expect(result.record).toMatchObject({
      document_number: RS3,
      ecli: 'ECLI:AT:VWGH:2025:RA2023210160.L02',
      rechtssatz_ordinal: '3',
    });
  });

  it.each([
    ['1', 'JWR_2023210160_20251218L01'],
    ['2', 'JWR_2023210160_20251218L02'],
    ['6', 'JWR_2023210160_20251218L06'],
    ['03', RS3],
  ])(
    'RS %s picks %s by its ordinal, not the hit whose ECLI ends in it',
    async (ordinal, expected) => {
      const result = await resolveAgainst(searchCaseLaw, RA_2023_21_0160, {
        citation: `Ra 2023/21/0160 RS ${ordinal}`,
      });
      expect(documentNumberOf(result)).toBe(expected);
      expect(result.resolution_note).toBe(NOTE(String(Number(ordinal))));
    },
  );

  it('picks by ordinal whatever order RIS lists the page in', async () => {
    const base = page(RA_2023_21_0160);
    searchCaseLaw.mockResolvedValue({ ...base, hits: [...base.hits].reverse() });
    const result = await lookup({ citation: 'Ra 2023/21/0160 RS 3' });
    expect(documentNumberOf(result)).toBe(RS3);
  });

  it('an ordinal the decision lacks returns found: false naming the ordinals it has, and the listing selects its Rechtssätze', async () => {
    const result = await resolveAgainst(searchCaseLaw, RA_2023_21_0160, {
      citation: 'Ra 2023/21/0160 RS 9',
    });
    const guidance = ORDINAL_MISS('RS 9', 'RS 1, RS 2, RS 3, RS 4, RS 5 and RS 6');
    expect(searchCaseLaw).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ found: false, kind: 'case_number', guidance });

    // The listing is a ris_search_case_law call as written, selecting the decision's headnotes.
    const recipe =
      /list them with ris_search_case_law court: (\w+), case_number: ("[^"]+"), decision_type: (\w+)\.$/.exec(
        guidance,
      );
    searchCaseLaw.mockClear();
    await risSearchCaseLaw.handler(
      risSearchCaseLaw.input.parse({
        court: recipe![1],
        case_number: JSON.parse(recipe![2]!),
        decision_type: recipe![3],
      }),
      createMockContext({ errors: risSearchCaseLaw.errors }),
    );
    expect(buildCaseLawRequest(searchCaseLaw.mock.calls[0]?.[0]).params).toMatchObject({
      Applikation: 'Vwgh',
      'Dokumenttyp.SucheInRechtssaetzen': 'true',
      Geschaeftszahl: 'Ra 2023/21/0160',
    });
    expect(buildCaseLawRequest(searchCaseLaw.mock.calls[0]?.[0]).params).not.toHaveProperty(
      'Dokumenttyp.SucheInEntscheidungstexten',
    );
  });

  it('never picks a Rechtssatz another decision leads, though it carries the ordinal', async () => {
    // Derived from the capture: RS 3 re-filed under a decision of its "Serie".
    const base = page(RA_2023_21_0160);
    const hits = base.hits.map((hit) =>
      hit.documentNumber === RS3
        ? {
            ...hit,
            metadata: { ...hit.metadata, caseNumbers: ['Ra 2024/21/0213'] } as RisHit['metadata'],
          }
        : hit,
    );
    searchCaseLaw.mockResolvedValue({ ...base, hits });
    const result = await lookup({ citation: 'Ra 2023/21/0160 RS 3' });
    expect(result).toEqual({
      found: false,
      kind: 'case_number',
      guidance: ORDINAL_MISS('RS 3', 'RS 1, RS 2, RS 4, RS 5 and RS 6'),
    });
  });

  it('a decision with no Rechtssatz returns found: false saying so', async () => {
    // Derived from the capture: the decision text alone, as AW 2010/10/0040's page holds.
    const base = page(RA_2023_21_0160);
    searchCaseLaw.mockResolvedValue({
      ...base,
      hits: [hitOf('JWT_2023210160_20251218L00')],
      total: 1,
    });
    const result = await lookup({ citation: 'Ra 2023/21/0160 RS 1' });
    expect(result).toEqual({ found: false, kind: 'case_number', guidance: NO_RECHTSSATZ });
  });

  it('a Geschäftszahl RIS lacks returns the case-number miss, naming the number alone', async () => {
    searchCaseLaw.mockResolvedValue(zeroHits());
    const result = await lookup({ citation: 'Ra 2023/21/0160, RS 3' });
    expect(searchCaseLaw.mock.calls).toEqual([[SEARCHED, expect.anything(), expect.anything()]]);
    expect(result).toEqual({ found: false, kind: 'case_number', guidance: CASE_MISS });
  });

  it('a page holding only other decisions’ documents is the case-number miss too', async () => {
    const base = page(RA_2023_21_0160);
    const hits = base.hits.map(
      (hit) =>
        ({
          ...hit,
          metadata: { ...hit.metadata, caseNumbers: ['Ra 2024/21/0213'] },
        }) as RisHit,
    );
    searchCaseLaw.mockResolvedValue({ ...base, hits });
    const result = await lookup({ citation: 'Ra 2023/21/0160 RS 3' });
    expect(result).toEqual({ found: false, kind: 'case_number', guidance: CASE_MISS });
  });

  it.each([
    [{ citation: 'G 13/2025 RS 3' }, 'vfgh', 'G 13/2025 RS 3'],
    [{ citation: '14Os49/26a RS 3' }, 'justiz', '14Os49/26a RS 3'],
    [{ citation: 'W213 2337298-1, Rz 5' }, 'bvwg', 'W213 2337298-1, Rz 5'],
    [{ citation: 'Ra 2023/21/0160 RS 3', court: 'vfgh' }, 'vfgh', 'Ra 2023/21/0160 RS 3'],
  ])(
    '%o reaches another court, which searches it whole as before',
    async (input, court, caseNumber) => {
      const { courts, result } = await probedCourts(input);
      expect(courts).toEqual([court]);
      expect(searchCaseLaw.mock.calls[0]?.[0]).toMatchObject({ caseNumber });
      expect(result.found).toBe(false);
      expect(result.guidance).toContain(`No decision for '${caseNumber}' in `);
    },
  );

  it.each([
    'Ra 2023/21/0160 RS 123',
    'Ra 2023/21/0160 RS 1 und 2',
    'Ra 2023/21/0160 RS 3 bis 4',
    'Ra 2023/21/0160 RS',
    'Ra 2023/21/0160 Kurs 3',
    'Ra 2023/21/0160 RS0022961',
  ])('"%s" names no ordinal and is searched whole on vwgh', async (citation) => {
    const { courts, result } = await probedCourts({ citation });
    expect(courts).toEqual(['vwgh']);
    expect(searchCaseLaw.mock.calls[0]?.[0]).toEqual({
      caseNumber: citation,
      court: 'vwgh',
      pageSize: 100,
    });
    expect(result.guidance).toContain(`No decision for '${citation}' in Vwgh.`);
  });

  it.each([
    ['Ra 2023/21/0160, Rz 31', 'Rz 31'],
    ['Ra 2023/21/0160 Rn 31', 'Rn 31'],
    ['Ra 2023/21/0160 RZ16', 'RZ16'],
    ['Ra 2023/21/0160, Rz 15 bis 16', 'Rz 15 bis 16'],
    ['VwGH Ra 2023/21/0160, Rn 9', 'Rn 9'],
  ])('"%s" sets %s aside and resolves the decision text', async (citation, paragraph) => {
    const result = await resolveAgainst(searchCaseLaw, RA_2023_21_0160, { citation });
    expect(searchCaseLaw.mock.calls).toEqual([[SEARCHED, expect.anything(), expect.anything()]]);
    expect(documentNumberOf(result)).toBe('JWT_2023210160_20251218L00');
    expect(result.alternatives_count).toBe(6);
    expect(result.resolution_note).toBe(PARAGRAPH_NOTE(paragraph));
    expect(result.record).not.toHaveProperty('rechtssatz_ordinal');
  });

  it('a paragraph number after a Geschäftszahl RIS lacks returns the miss naming the number alone', async () => {
    searchCaseLaw.mockResolvedValue(zeroHits());
    const result = await lookup({ citation: 'Ra 2023/21/0160 Rn 31' });
    expect(result).toEqual({ found: false, kind: 'case_number', guidance: CASE_MISS });
  });

  it('renders the ordinal pick, an ordinal miss, and a set-aside paragraph number on both surfaces', async () => {
    searchCaseLaw.mockResolvedValue(page(RA_2023_21_0160));
    const found = await runToolContract(risLookupCitation, { citation: 'Ra 2023/21/0160 RS 3' });
    expect(found.structuredContent).toMatchObject({
      found: true,
      kind: 'case_number',
      resolution_note: NOTE('3'),
    });
    const record = (found.structuredContent as { record: object }).record;
    expect(record).toMatchObject({ rechtssatz_ordinal: '3' });
    expectRecordRendered(contentText(found), record);
    expect(readCommonMark(contentText(found))).toContain(
      `⟨strong⟩resolution_note⟨/strong⟩: ${NOTE('3')}`,
    );

    const missed = await runToolContract(risLookupCitation, { citation: 'Ra 2023/21/0160 RS 9' });
    const guidance = ORDINAL_MISS('RS 9', 'RS 1, RS 2, RS 3, RS 4, RS 5 and RS 6');
    expect(missed.structuredContent).toEqual({ found: false, kind: 'case_number', guidance });
    expect(readCommonMark(contentText(missed))).toBe(
      `⟨strong⟩found⟨/strong⟩: false\n⟨strong⟩kind⟨/strong⟩: case_number\n\n${guidance}`,
    );

    const paragraph = await runToolContract(risLookupCitation, {
      citation: 'Ra 2023/21/0160, Rz 31',
    });
    expect(readCommonMark(contentText(paragraph))).toContain(
      `⟨strong⟩resolution_note⟨/strong⟩: ${PARAGRAPH_NOTE('Rz 31')}`,
    );
  });
});

describe('risLookupCitation — a VwGH decision cited with E|B [VS] <date> (#118)', () => {
  /*
   * Live RIS OGD search captures (2026-12-06): 2006/08/0319 (Erkenntnis, Text + RS 1–2),
   * Ro 2019/22/0010 (multi-decision GZ: 2024-04-11 Erkenntnis + 2022-12-21 Beschluss, each with
   * Text + RS 1), and Ra 2021/03/0328 (ErkenntnisVS, RS 1–5 where RS 3 carries ECLI .L04).
   */
  const RAW_2006_08_0319 = {
    OgdSearchResult: {
      OgdDocumentResults: {
        Hits: { '@pageNumber': '1', '@pageSize': '100', '#text': '3' },
        OgdDocumentReference: [
          {
            Data: {
              Metadaten: {
                Technisch: {
                  ID: 'JWT_2006080319_20071219X00',
                  Applikation: 'Vwgh',
                  Organ: 'Verwaltungsgerichtshof (VwGH)',
                },
                Allgemein: {
                  Veroeffentlicht: '2008-02-08',
                  Geaendert: '2012-09-27',
                  DokumentUrl:
                    'https://ogd.ris.bka.gv.at/Dokument.wxe?Abfrage=Vwgh&Dokumentnummer=JWT_2006080319_20071219X00',
                },
                Judikatur: {
                  Dokumenttyp: 'Text',
                  Geschaeftszahl: { item: '2006/08/0319' },
                  Normen: { item: ['ABGB §7;', 'AVG §56;', 'VwRallg;'] },
                  Entscheidungsdatum: '2007-12-19',
                  EuropeanCaseLawIdentifier: 'ECLI:AT:VWGH:2007:2006080319.X00',
                  Vwgh: { Entscheidungsart: 'Erkenntnis' },
                },
              },
              Dokumentliste: {
                ContentReference: {
                  ContentType: 'MainDocument',
                  Name: 'Hauptdokument',
                  Urls: {
                    ContentUrl: [
                      {
                        DataType: 'Html',
                        Url: 'https://ogd.ris.bka.gv.at/Dokumente/Vwgh/JWT_2006080319_20071219X00/JWT_2006080319_20071219X00.html',
                      },
                    ],
                  },
                },
              },
            },
          },
          {
            Data: {
              Metadaten: {
                Technisch: {
                  ID: 'JWR_2006080319_20071219X01',
                  Applikation: 'Vwgh',
                  Organ: 'Verwaltungsgerichtshof (VwGH)',
                },
                Allgemein: {
                  Veroeffentlicht: '2008-02-08',
                  Geaendert: '2012-09-27',
                  DokumentUrl:
                    'https://ogd.ris.bka.gv.at/Dokument.wxe?Abfrage=Vwgh&Dokumentnummer=JWR_2006080319_20071219X01',
                },
                Judikatur: {
                  Dokumenttyp: 'Rechtssatz',
                  Geschaeftszahl: { item: '2006/08/0319' },
                  Normen: { item: ['AVG §56;', 'VwRallg;'] },
                  Entscheidungsdatum: '2007-12-19',
                  EuropeanCaseLawIdentifier: 'ECLI:AT:VWGH:2007:2006080319.X01',
                  Vwgh: { Rechtssatznummer: '1', Entscheidungsart: 'Erkenntnis' },
                },
              },
              Dokumentliste: {
                ContentReference: {
                  ContentType: 'MainDocument',
                  Name: 'Hauptdokument',
                  Urls: {
                    ContentUrl: [
                      {
                        DataType: 'Html',
                        Url: 'https://ogd.ris.bka.gv.at/Dokumente/Vwgh/JWR_2006080319_20071219X01/JWR_2006080319_20071219X01.html',
                      },
                    ],
                  },
                },
              },
            },
          },
          {
            Data: {
              Metadaten: {
                Technisch: {
                  ID: 'JWR_2006080319_20071219X02',
                  Applikation: 'Vwgh',
                  Organ: 'Verwaltungsgerichtshof (VwGH)',
                },
                Allgemein: {
                  Veroeffentlicht: '2008-02-08',
                  Geaendert: '2012-09-27',
                  DokumentUrl:
                    'https://ogd.ris.bka.gv.at/Dokument.wxe?Abfrage=Vwgh&Dokumentnummer=JWR_2006080319_20071219X02',
                },
                Judikatur: {
                  Dokumenttyp: 'Rechtssatz',
                  Geschaeftszahl: { item: '2006/08/0319' },
                  Normen: { item: ['ABGB §7;', 'VwRallg;'] },
                  Entscheidungsdatum: '2007-12-19',
                  EuropeanCaseLawIdentifier: 'ECLI:AT:VWGH:2007:2006080319.X02',
                  Vwgh: { Rechtssatznummer: '2', Entscheidungsart: 'Erkenntnis' },
                },
              },
              Dokumentliste: {
                ContentReference: {
                  ContentType: 'MainDocument',
                  Name: 'Hauptdokument',
                  Urls: {
                    ContentUrl: [
                      {
                        DataType: 'Html',
                        Url: 'https://ogd.ris.bka.gv.at/Dokumente/Vwgh/JWR_2006080319_20071219X02/JWR_2006080319_20071219X02.html',
                      },
                    ],
                  },
                },
              },
            },
          },
        ],
      },
    },
  };

  const RAW_RO_2019_22_0010 = {
    OgdSearchResult: {
      OgdDocumentResults: {
        Hits: { '@pageNumber': '1', '@pageSize': '100', '#text': '4' },
        OgdDocumentReference: [
          {
            Data: {
              Metadaten: {
                Technisch: {
                  ID: 'JWT_2019220010_20240411J00',
                  Applikation: 'Vwgh',
                  Organ: 'Verwaltungsgerichtshof (VwGH)',
                },
                Allgemein: {
                  Veroeffentlicht: '2024-05-14',
                  Geaendert: '2024-06-04',
                  DokumentUrl:
                    'https://ogd.ris.bka.gv.at/Dokument.wxe?Abfrage=Vwgh&Dokumentnummer=JWT_2019220010_20240411J00',
                },
                Judikatur: {
                  Dokumenttyp: 'Text',
                  Geschaeftszahl: { item: 'Ro 2019/22/0010' },
                  Normen: { item: ['NAG 2005 §46', 'VwGG §42 Abs2 Z1'] },
                  Entscheidungsdatum: '2024-04-11',
                  EuropeanCaseLawIdentifier: 'ECLI:AT:VWGH:2024:RO2019220010.J00',
                  Vwgh: { Entscheidungsart: 'Erkenntnis' },
                },
              },
              Dokumentliste: {
                ContentReference: {
                  ContentType: 'MainDocument',
                  Name: 'Hauptdokument',
                  Urls: {
                    ContentUrl: [
                      {
                        DataType: 'Html',
                        Url: 'https://ogd.ris.bka.gv.at/Dokumente/Vwgh/JWT_2019220010_20240411J00/JWT_2019220010_20240411J00.html',
                      },
                    ],
                  },
                },
              },
            },
          },
          {
            Data: {
              Metadaten: {
                Technisch: {
                  ID: 'JWR_2019220010_20240411J01',
                  Applikation: 'Vwgh',
                  Organ: 'Verwaltungsgerichtshof (VwGH)',
                },
                Allgemein: {
                  Veroeffentlicht: '2024-05-14',
                  Geaendert: '2024-06-04',
                  DokumentUrl:
                    'https://ogd.ris.bka.gv.at/Dokument.wxe?Abfrage=Vwgh&Dokumentnummer=JWR_2019220010_20240411J01',
                },
                Judikatur: {
                  Dokumenttyp: 'Rechtssatz',
                  Geschaeftszahl: { item: 'Ro 2019/22/0010' },
                  Normen: { item: ['NAG 2005 §46', 'VwGG §42 Abs2 Z1'] },
                  Entscheidungsdatum: '2024-04-11',
                  EuropeanCaseLawIdentifier: 'ECLI:AT:VWGH:2024:RO2019220010.J01',
                  Vwgh: { Rechtssatznummer: '1', Entscheidungsart: 'Erkenntnis' },
                },
              },
              Dokumentliste: {
                ContentReference: {
                  ContentType: 'MainDocument',
                  Name: 'Hauptdokument',
                  Urls: {
                    ContentUrl: [
                      {
                        DataType: 'Html',
                        Url: 'https://ogd.ris.bka.gv.at/Dokumente/Vwgh/JWR_2019220010_20240411J01/JWR_2019220010_20240411J01.html',
                      },
                    ],
                  },
                },
              },
            },
          },
          {
            Data: {
              Metadaten: {
                Technisch: {
                  ID: 'JWT_2019220010_20221221J00',
                  Applikation: 'Vwgh',
                  Organ: 'Verwaltungsgerichtshof (VwGH)',
                },
                Allgemein: {
                  Veroeffentlicht: '2023-02-01',
                  Geaendert: '2023-02-22',
                  DokumentUrl:
                    'https://ogd.ris.bka.gv.at/Dokument.wxe?Abfrage=Vwgh&Dokumentnummer=JWT_2019220010_20221221J00',
                },
                Judikatur: {
                  Dokumenttyp: 'Text',
                  Geschaeftszahl: { item: 'Ro 2019/22/0010' },
                  Normen: { item: ['AVG §38', 'NAG 2005 §46 Abs1'] },
                  Entscheidungsdatum: '2022-12-21',
                  EuropeanCaseLawIdentifier: 'ECLI:AT:VWGH:2022:RO2019220010.J00',
                  Vwgh: { Entscheidungsart: 'Beschluss' },
                },
              },
              Dokumentliste: {
                ContentReference: {
                  ContentType: 'MainDocument',
                  Name: 'Hauptdokument',
                  Urls: {
                    ContentUrl: [
                      {
                        DataType: 'Html',
                        Url: 'https://ogd.ris.bka.gv.at/Dokumente/Vwgh/JWT_2019220010_20221221J00/JWT_2019220010_20221221J00.html',
                      },
                    ],
                  },
                },
              },
            },
          },
          {
            Data: {
              Metadaten: {
                Technisch: {
                  ID: 'JWR_2019220010_20221221J01',
                  Applikation: 'Vwgh',
                  Organ: 'Verwaltungsgerichtshof (VwGH)',
                },
                Allgemein: {
                  Veroeffentlicht: '2023-02-01',
                  Geaendert: '2023-02-22',
                  DokumentUrl:
                    'https://ogd.ris.bka.gv.at/Dokument.wxe?Abfrage=Vwgh&Dokumentnummer=JWR_2019220010_20221221J01',
                },
                Judikatur: {
                  Dokumenttyp: 'Rechtssatz',
                  Geschaeftszahl: { item: 'Ro 2019/22/0010' },
                  Normen: { item: ['AVG §38', 'NAG 2005 §46 Abs1'] },
                  Entscheidungsdatum: '2022-12-21',
                  EuropeanCaseLawIdentifier: 'ECLI:AT:VWGH:2022:RO2019220010.J01',
                  Vwgh: { Rechtssatznummer: '1', Entscheidungsart: 'Beschluss' },
                },
              },
              Dokumentliste: {
                ContentReference: {
                  ContentType: 'MainDocument',
                  Name: 'Hauptdokument',
                  Urls: {
                    ContentUrl: [
                      {
                        DataType: 'Html',
                        Url: 'https://ogd.ris.bka.gv.at/Dokumente/Vwgh/JWR_2019220010_20221221J01/JWR_2019220010_20221221J01.html',
                      },
                    ],
                  },
                },
              },
            },
          },
        ],
      },
    },
  };

  const RAW_RA_2021_03_0328_VS = {
    OgdSearchResult: {
      OgdDocumentResults: {
        Hits: { '@pageNumber': '1', '@pageSize': '100', '#text': '5' },
        OgdDocumentReference: [
          {
            Data: {
              Metadaten: {
                Technisch: {
                  ID: 'JWR_2021030328_20220627L01',
                  Applikation: 'Vwgh',
                  Organ: 'Verwaltungsgerichtshof (VwGH)',
                },
                Allgemein: {
                  Veroeffentlicht: '2022-07-28',
                  Geaendert: '2022-07-29',
                  DokumentUrl:
                    'https://ogd.ris.bka.gv.at/Dokument.wxe?Abfrage=Vwgh&Dokumentnummer=JWR_2021030328_20220627L01',
                },
                Judikatur: {
                  Dokumenttyp: 'Rechtssatz',
                  Geschaeftszahl: { item: 'Ra 2021/03/0328' },
                  Normen: { item: ['VStG §44a Z2', 'VwGG §13 Abs1 Z1'] },
                  Entscheidungsdatum: '2022-06-27',
                  EuropeanCaseLawIdentifier: 'ECLI:AT:VWGH:2022:RA2021030328.L01',
                  Vwgh: { Rechtssatznummer: '1', Entscheidungsart: 'ErkenntnisVS' },
                },
              },
              Dokumentliste: {
                ContentReference: {
                  ContentType: 'MainDocument',
                  Name: 'Hauptdokument',
                  Urls: {
                    ContentUrl: [
                      {
                        DataType: 'Html',
                        Url: 'https://ogd.ris.bka.gv.at/Dokumente/Vwgh/JWR_2021030328_20220627L01/JWR_2021030328_20220627L01.html',
                      },
                    ],
                  },
                },
              },
            },
          },
          {
            Data: {
              Metadaten: {
                Technisch: {
                  ID: 'JWR_2021030328_20220627L03',
                  Applikation: 'Vwgh',
                  Organ: 'Verwaltungsgerichtshof (VwGH)',
                },
                Allgemein: {
                  Veroeffentlicht: '2022-07-28',
                  Geaendert: '2022-07-29',
                  DokumentUrl:
                    'https://ogd.ris.bka.gv.at/Dokument.wxe?Abfrage=Vwgh&Dokumentnummer=JWR_2021030328_20220627L03',
                },
                Judikatur: {
                  Dokumenttyp: 'Rechtssatz',
                  Geschaeftszahl: { item: 'Ra 2021/03/0328' },
                  Normen: { item: ['VStG §44a Z1', 'VStG §44a Z2', 'VStG §44a Z3'] },
                  Entscheidungsdatum: '2022-06-27',
                  EuropeanCaseLawIdentifier: 'ECLI:AT:VWGH:2022:RA2021030328.L04',
                  Vwgh: { Rechtssatznummer: '3', Entscheidungsart: 'ErkenntnisVS' },
                },
              },
              Dokumentliste: {
                ContentReference: {
                  ContentType: 'MainDocument',
                  Name: 'Hauptdokument',
                  Urls: {
                    ContentUrl: [
                      {
                        DataType: 'Html',
                        Url: 'https://ogd.ris.bka.gv.at/Dokumente/Vwgh/JWR_2021030328_20220627L03/JWR_2021030328_20220627L03.html',
                      },
                    ],
                  },
                },
              },
            },
          },
          {
            Data: {
              Metadaten: {
                Technisch: {
                  ID: 'JWR_2021030328_20220627L04',
                  Applikation: 'Vwgh',
                  Organ: 'Verwaltungsgerichtshof (VwGH)',
                },
                Allgemein: {
                  Veroeffentlicht: '2022-07-28',
                  Geaendert: '2022-07-29',
                  DokumentUrl:
                    'https://ogd.ris.bka.gv.at/Dokument.wxe?Abfrage=Vwgh&Dokumentnummer=JWR_2021030328_20220627L04',
                },
                Judikatur: {
                  Dokumenttyp: 'Rechtssatz',
                  Geschaeftszahl: { item: 'Ra 2021/03/0328' },
                  Normen: { item: ['VStG §1', 'VStG §44a'] },
                  Entscheidungsdatum: '2022-06-27',
                  EuropeanCaseLawIdentifier: 'ECLI:AT:VWGH:2022:RA2021030328.L03',
                  Vwgh: { Rechtssatznummer: '4', Entscheidungsart: 'ErkenntnisVS' },
                },
              },
              Dokumentliste: {
                ContentReference: {
                  ContentType: 'MainDocument',
                  Name: 'Hauptdokument',
                  Urls: {
                    ContentUrl: [
                      {
                        DataType: 'Html',
                        Url: 'https://ogd.ris.bka.gv.at/Dokumente/Vwgh/JWR_2021030328_20220627L04/JWR_2021030328_20220627L04.html',
                      },
                    ],
                  },
                },
              },
            },
          },
        ],
      },
    },
  };

  // Characterization: non-VwGH courts and non-E/B tails are searched whole without stripping.
  it.each([
    [{ citation: 'G 13/2025 E 19. Dezember 2007' }, 'vfgh', 'G 13/2025 E 19. Dezember 2007'],
    [{ citation: '14Os49/26a B 19.12.2007' }, 'justiz', '14Os49/26a B 19.12.2007'],
    [
      { citation: '2006/08/0319 E 19. Dezember 2007', court: 'vfgh' },
      'vfgh',
      '2006/08/0319 E 19. Dezember 2007',
    ],
  ])(
    'characterization: %o reaches another court and is searched whole',
    async (input, court, caseNumber) => {
      const { courts, result } = await probedCourts(input);
      expect(courts).toEqual([court]);
      expect(searchCaseLaw.mock.calls[0]?.[0]).toMatchObject({ caseNumber });
      expect(result.found).toBe(false);
    },
  );

  it.each([
    '2006/08/0319 X 19. Dezember 2007',
    '2006/08/0319 VS 19. Dezember 2007',
    '2006/08/0319 E 19. Dezember 2007 VwSlg 17350 A/2007',
  ])(
    'characterization: "%s" is not an E|B <date> form and is searched whole on vwgh',
    async (citation) => {
      const { courts } = await probedCourts({ citation });
      expect(courts).toEqual(['vwgh']);
      expect(searchCaseLaw.mock.calls[0]?.[0]).toEqual({
        caseNumber: citation,
        court: 'vwgh',
        pageSize: 100,
      });
    },
  );

  // Reproducing tests for #118.
  it.each([
    { citation: '2006/08/0319 E 19. Dezember 2007' },
    { citation: '2006/08/0319 E 19.12.2007' },
    { citation: 'VwGH 2006/08/0319 E 19. Dezember 2007' },
    { citation: '2006/08/0319 e 19. dezember 2007' },
    { citation: '2006/08/0319 E 19. Dezember 2007;' },
    { citation: '2006/08/0319 E 19.12.2007', court: 'vwgh', kind: 'case_number' },
  ])('%o resolves to JWT_2006080319_20071219X00 in one bare-GZ request', async (input) => {
    const parsedPage = parseSearchResponse(RAW_2006_08_0319);
    searchCaseLaw.mockResolvedValue(parsedPage);
    const result = await lookup(input);
    expect(searchCaseLaw.mock.calls).toEqual([
      [
        { caseNumber: '2006/08/0319', court: 'vwgh', pageSize: 100 },
        expect.anything(),
        expect.anything(),
      ],
    ]);
    expect(result.found).toBe(true);
    expect(result.kind).toBe('case_number');
    expect(documentNumberOf(result)).toBe('JWT_2006080319_20071219X00');
    expect(result.alternatives_count).toBe(2);
  });

  it.each([
    '2006/08/0319 E 19. Dezember 2007 RS 2',
    '2006/08/0319 E 19. Dezember 2007, RS 2',
    '2006/08/0319 E 19.12.2007 RS 2',
    '2006/08/0319 E 19. Dezember 2007 Rechtssatz 2',
  ])('"%s" resolves to JWR_2006080319_20071219X02 with no alternatives_count', async (citation) => {
    searchCaseLaw.mockResolvedValue(parseSearchResponse(RAW_2006_08_0319));
    const result = await lookup({ citation });
    expect(searchCaseLaw.mock.calls).toEqual([
      [
        { caseNumber: '2006/08/0319', court: 'vwgh', pageSize: 100 },
        expect.anything(),
        expect.anything(),
      ],
    ]);
    expect(result.found).toBe(true);
    expect(documentNumberOf(result)).toBe('JWR_2006080319_20071219X02');
    expect(result).not.toHaveProperty('alternatives_count');
  });

  it('"2006/08/0319 E 19. Dezember 2007, Rz 5" resolves to decision text with paragraph note', async () => {
    searchCaseLaw.mockResolvedValue(parseSearchResponse(RAW_2006_08_0319));
    const result = await lookup({ citation: '2006/08/0319 E 19. Dezember 2007, Rz 5' });
    expect(searchCaseLaw.mock.calls).toEqual([
      [
        { caseNumber: '2006/08/0319', court: 'vwgh', pageSize: 100 },
        expect.anything(),
        expect.anything(),
      ],
    ]);
    expect(documentNumberOf(result)).toBe('JWT_2006080319_20071219X00');
    expect(result.resolution_note).toContain('The paragraph number Rz 5 was not searched');
  });

  it.each([
    'Ra 2021/03/0328 E VS 27. Juni 2022 RS 3',
    'VwGH Ra 2021/03/0328 e vs 27. juni 2022 RS 3',
    'Ra 2021/03/0328 E 27.06.2022 RS 3',
  ])('"%s" resolves to JWR_2021030328_20220627L03 matching ErkenntnisVS', async (citation) => {
    searchCaseLaw.mockResolvedValue(parseSearchResponse(RAW_RA_2021_03_0328_VS));
    const result = await lookup({ citation });
    expect(searchCaseLaw.mock.calls).toEqual([
      [
        { caseNumber: 'Ra 2021/03/0328', court: 'vwgh', pageSize: 100 },
        expect.anything(),
        expect.anything(),
      ],
    ]);
    expect(result.found).toBe(true);
    expect(documentNumberOf(result)).toBe('JWR_2021030328_20220627L03');
    expect(result.record).toMatchObject({
      decision_kind: 'ErkenntnisVS',
      rechtssatz_ordinal: '3',
    });
  });

  it.each([
    ['Ro 2019/22/0010 B 21. Dezember 2022', 'JWT_2019220010_20221221J00', 1],
    ['Ro 2019/22/0010 B 21.12.2022', 'JWT_2019220010_20221221J00', 1],
    ['Ro 2019/22/0010 B 21. Dezember 2022 RS 1', 'JWR_2019220010_20221221J01', undefined],
    ['Ro 2019/22/0010 E 11. April 2024', 'JWT_2019220010_20240411J00', 1],
    ['Ro 2019/22/0010 E 11. April 2024 RS 1', 'JWR_2019220010_20240411J01', undefined],
  ])(
    'multi-decision GZ "%s" selects %s by filtering date and kind before ranking/RS',
    async (citation, expectedDoc, expectedAlternatives) => {
      searchCaseLaw.mockResolvedValue(parseSearchResponse(RAW_RO_2019_22_0010));
      const result = await lookup({ citation });
      expect(searchCaseLaw).toHaveBeenCalledTimes(1);
      expect(result.found).toBe(true);
      expect(documentNumberOf(result)).toBe(expectedDoc);
      expect(result.alternatives_count).toBe(expectedAlternatives);
    },
  );

  it('multi-decision GZ resolves identically when RIS lists the hits in reverse order', async () => {
    const base = parseSearchResponse(RAW_RO_2019_22_0010);
    searchCaseLaw.mockResolvedValue({ ...base, hits: [...base.hits].reverse() });
    const beschluss = await lookup({ citation: 'Ro 2019/22/0010 B 21. Dezember 2022 RS 1' });
    expect(documentNumberOf(beschluss)).toBe('JWR_2019220010_20221221J01');
    const erkenntnis = await lookup({ citation: 'Ro 2019/22/0010 E 11. April 2024' });
    expect(documentNumberOf(erkenntnis)).toBe('JWT_2019220010_20240411J00');
  });

  it('B and B VS match BeschlussVS', async () => {
    const base = parseSearchResponse(RAW_RO_2019_22_0010);
    const hits = base.hits.map((hit) =>
      hit.metadata.controller === 'Judikatur' && hit.metadata.decisionDate === '2022-12-21'
        ? { ...hit, metadata: { ...hit.metadata, decisionKind: 'BeschlussVS' } }
        : hit,
    );
    searchCaseLaw.mockResolvedValue({ ...base, hits });
    for (const citation of [
      'Ro 2019/22/0010 B VS 21. Dezember 2022',
      'Ro 2019/22/0010 B 21.12.2022 RS 1',
    ]) {
      const result = await lookup({ citation });
      expect(result.found).toBe(true);
      expect(result.record).toMatchObject({ decision_kind: 'BeschlussVS' });
    }
  });

  it.each([
    ['1. Jänner 2024', '2024-01-01'],
    ['1. Jaenner 2024', '2024-01-01'],
    ['1. Januar 2024', '2024-01-01'],
    ['9. Feber 2024', '2024-02-09'],
    ['29. Februar 2024', '2024-02-29'],
    ['29.02.2024', '2024-02-29'],
    ['9.2.2026', '2026-02-09'],
    ['09.02.2026', '2026-02-09'],
    ['15. März 2024', '2024-03-15'],
    ['15. Maerz 2024', '2024-03-15'],
    ['11. April 2024', '2024-04-11'],
    ['5. Mai 2024', '2024-05-05'],
    ['27. Juni 2022', '2022-06-27'],
    ['13. Juli 2022', '2022-07-13'],
    ['8. August 2024', '2024-08-08'],
    ['30. September 2024', '2024-09-30'],
    ['19. Oktober 2026', '2026-10-19'],
    ['3. November 2024', '2024-11-03'],
    ['19. Dezember 2007', '2007-12-19'],
    ['19.Dezember 2007', '2007-12-19'],
    ['19. 12. 2007', '2007-12-19'],
  ])('parses date spelling "%s" as %s', async (dateText, expectedIso) => {
    const base = parseSearchResponse(RAW_2006_08_0319);
    const hits = base.hits.map((hit) => ({
      ...hit,
      metadata: { ...hit.metadata, decisionDate: expectedIso } as RisHit['metadata'],
    }));
    searchCaseLaw.mockResolvedValue({ ...base, hits });
    const result = await lookup({ citation: `2006/08/0319 E ${dateText}` });
    expect(result.found).toBe(true);
    expect(result.resolution_note).toContain(`matched to Erkenntnis on ${expectedIso}`);
  });

  it.each([
    '2006/08/0319 E 31. Februar 2007',
    '2006/08/0319 E 29.02.2007',
    '2006/08/0319 E 29.02.1900',
    '2006/08/0319 E 31. April 2007 RS 2',
    '2006/08/0319 E 32. Dezember 2007',
    '2006/08/0319 E 00.12.2007',
    '2006/08/0319 E 19.13.2007',
    '2006/08/0319 B 31.06.2024, Rz 5',
  ])(
    'impossible calendar date "%s" returns found: false offline with 0 RIS calls',
    async (citation) => {
      const result = await lookup({ citation });
      expect(searchCaseLaw).not.toHaveBeenCalled();
      expect(result.found).toBe(false);
      expect(result.kind).toBe('case_number');
      expect(result.guidance).toContain('no such calendar date');
    },
  );

  it('wrong date returns found: false naming RIS actual date and kind, and multi-decision lists all', async () => {
    searchCaseLaw.mockResolvedValue(parseSearchResponse(RAW_2006_08_0319));
    const single = await lookup({ citation: '2006/08/0319 E 20. Dezember 2007' });
    expect(searchCaseLaw).toHaveBeenCalledTimes(1);
    expect(single.found).toBe(false);
    expect(single.kind).toBe('case_number');
    expect(single.guidance).toContain('Erkenntnis on 2007-12-19');
    expect(single.guidance).toContain(
      'All matches: ris_search_case_law court: vwgh, case_number: "2006/08/0319".',
    );

    searchCaseLaw.mockResolvedValue(parseSearchResponse(RAW_RO_2019_22_0010));
    const multi = await lookup({ citation: 'Ro 2019/22/0010 E 1. Jänner 2023' });
    expect(multi.found).toBe(false);
    expect(multi.guidance).toContain('Erkenntnis on 2024-04-11 and Beschluss on 2022-12-21');
  });

  it('wrong kind returns found: false naming actual kind and date (Erkenntnis, ErkenntnisVS, Beschluss)', async () => {
    searchCaseLaw.mockResolvedValue(parseSearchResponse(RAW_2006_08_0319));
    const single = await lookup({ citation: '2006/08/0319 B 19. Dezember 2007' });
    expect(searchCaseLaw).toHaveBeenCalledTimes(1);
    expect(single.found).toBe(false);
    expect(single.kind).toBe('case_number');
    expect(single.guidance).toContain('Erkenntnis on 2007-12-19');
    expect(single.guidance).toContain(
      'All matches: ris_search_case_law court: vwgh, case_number: "2006/08/0319".',
    );

    searchCaseLaw.mockResolvedValue(parseSearchResponse(RAW_RA_2021_03_0328_VS));
    const vs = await lookup({ citation: 'Ra 2021/03/0328 B VS 27. Juni 2022 RS 3' });
    expect(vs.found).toBe(false);
    expect(vs.guidance).toContain('ErkenntnisVS on 2022-06-27');

    searchCaseLaw.mockResolvedValue(parseSearchResponse(RAW_RO_2019_22_0010));
    const multi = await lookup({ citation: 'Ro 2019/22/0010 E 21. Dezember 2022' });
    expect(multi.found).toBe(false);
    expect(multi.guidance).toContain('Beschluss on 2022-12-21');
  });

  it('absent decision_kind in sparse upstream payload does not contradict E or B', async () => {
    const base = parseSearchResponse(RAW_2006_08_0319);
    const hits = base.hits.map((hit) => {
      if (hit.metadata.controller !== 'Judikatur') return hit;
      const { decisionKind: _omitted, ...rest } = hit.metadata;
      return { ...hit, metadata: rest };
    });
    searchCaseLaw.mockResolvedValue({ ...base, hits });
    const textHit = await lookup({ citation: '2006/08/0319 B 19. Dezember 2007' });
    expect(textHit.found).toBe(true);
    expect(documentNumberOf(textHit)).toBe('JWT_2006080319_20071219X00');
    const rsHit = await lookup({ citation: '2006/08/0319 E 19. Dezember 2007 RS 2' });
    expect(rsHit.found).toBe(true);
    expect(documentNumberOf(rsHit)).toBe('JWR_2006080319_20071219X02');
  });

  it('absent decision_date on every hit returns found: false without fabricating a date', async () => {
    const base = parseSearchResponse(RAW_2006_08_0319);
    const hits = base.hits.map((hit) => {
      if (hit.metadata.controller !== 'Judikatur') return hit;
      const { decisionDate: _omitted, ...rest } = hit.metadata;
      return { ...hit, metadata: rest };
    });
    searchCaseLaw.mockResolvedValue({ ...base, hits });
    const result = await lookup({ citation: '2006/08/0319 E 19. Dezember 2007' });
    expect(result.found).toBe(false);
    expect(result.guidance).toContain('holds no decision date on the matched documents');
  });

  it('zero RIS hits returns the case-number miss naming the bare Geschäftszahl', async () => {
    searchCaseLaw.mockResolvedValue(zeroHits());
    const result = await lookup({ citation: '2006/08/0319 E 19. Dezember 2007 RS 2' });
    expect(result.found).toBe(false);
    expect(result.guidance).toContain("No decision for '2006/08/0319' in Vwgh.");
  });

  it('ordinal miss after date filtering scopes available ordinals and recipe to that decision', async () => {
    const base = parseSearchResponse(RAW_RO_2019_22_0010);
    searchCaseLaw.mockResolvedValue(base);
    const miss = await lookup({ citation: 'Ro 2019/22/0010 B 21. Dezember 2022 RS 5' });
    expect(miss.found).toBe(false);
    expect(miss.guidance).toContain(
      "No Rechtssatz RS 5 in VwGH decision 'Ro 2019/22/0010' (2022-12-21) — its Rechtssätze by rechtssatz_ordinal are RS 1.",
    );
    expect(miss.guidance).toContain(
      'decided_from: "2022-12-21", decided_to: "2022-12-21", decision_type: headnote.',
    );

    // Date-matched decision with only Text (no Rechtssatz), while the other date still has RS 1.
    const textOnly2022 = base.hits.filter(
      (hit) => hit.documentNumber !== 'JWR_2019220010_20221221J01',
    );
    searchCaseLaw.mockResolvedValue({ ...base, hits: textOnly2022, total: textOnly2022.length });
    const noRs = await lookup({ citation: 'Ro 2019/22/0010 B 21. Dezember 2022 RS 1' });
    expect(noRs.found).toBe(false);
    expect(noRs.guidance).toContain(
      "VwGH decision 'Ro 2019/22/0010' (2022-12-21) has no Rechtssatz in RIS",
    );
  });

  it('alternative-listing recipe builds a valid Vwgh search narrowed to the cited decision date', async () => {
    searchCaseLaw.mockResolvedValue(parseSearchResponse(RAW_RO_2019_22_0010));
    const result = await lookup({ citation: 'Ro 2019/22/0010 B 21. Dezember 2022' });
    expect(result.resolution_note).toContain(
      'list them with ris_search_case_law court: vwgh, case_number: "Ro 2019/22/0010", decided_from: "2022-12-21", decided_to: "2022-12-21".',
    );
    searchCaseLaw.mockClear();
    await risSearchCaseLaw.handler(
      risSearchCaseLaw.input.parse({
        court: 'vwgh',
        case_number: 'Ro 2019/22/0010',
        decided_from: '2022-12-21',
        decided_to: '2022-12-21',
      }),
      createMockContext({ errors: risSearchCaseLaw.errors }),
    );
    expect(buildCaseLawRequest(searchCaseLaw.mock.calls[0]?.[0]).params).toMatchObject({
      Applikation: 'Vwgh',
      EntscheidungsdatumBis: '2022-12-21',
      EntscheidungsdatumVon: '2022-12-21',
      Geschaeftszahl: 'Ro 2019/22/0010',
    });
  });

  it('bare E|B <date> without a preceding Geschäftszahl is not stripped when court: vwgh is passed', async () => {
    searchCaseLaw.mockResolvedValue(zeroHits());
    const result = await lookup({ citation: 'E 19. Dezember 2007', court: 'vwgh' });
    expect(searchCaseLaw.mock.calls[0]?.[0]).toMatchObject({ caseNumber: 'E 19. Dezember 2007' });
    expect(result.found).toBe(false);
  });

  it('renders hits, RS picks, paragraph notes, offline impossible dates, and mismatches identically on structuredContent and content[]', async () => {
    searchCaseLaw.mockResolvedValue(parseSearchResponse(RAW_2006_08_0319));
    expectSameOnBothSurfaces(
      await runToolContract(risLookupCitation, { citation: '2006/08/0319 E 19. Dezember 2007' }),
    );
    expectSameOnBothSurfaces(
      await runToolContract(risLookupCitation, {
        citation: '2006/08/0319 E 19. Dezember 2007, Rz 5',
      }),
    );
    expectSameOnBothSurfaces(
      await runToolContract(risLookupCitation, { citation: '2006/08/0319 E 20. Dezember 2007' }),
    );
    expectSameOnBothSurfaces(
      await runToolContract(risLookupCitation, { citation: '2006/08/0319 B 19. Dezember 2007' }),
    );
    searchCaseLaw.mockClear();
    expectSameOnBothSurfaces(
      await runToolContract(risLookupCitation, { citation: '2006/08/0319 E 31. Februar 2007' }),
    );
    expect(searchCaseLaw).not.toHaveBeenCalled();

    searchCaseLaw.mockResolvedValue(parseSearchResponse(RAW_RA_2021_03_0328_VS));
    expectSameOnBothSurfaces(
      await runToolContract(risLookupCitation, {
        citation: 'Ra 2021/03/0328 E VS 27. Juni 2022 RS 3',
      }),
    );
  });
});

describe('risLookupCitation — the Rechtssatz-number reading stays linear in the citation length (#104)', () => {
  it.each([
    [
      'an unclosed Beisatz bracket',
      (n: number) => `RS0022961 [${'T1, '.repeat(Math.floor(n / 4))}`,
    ],
    [
      'an unclosed Beisatz bracket on one long line ending in a break',
      (n: number) => `RS0022961 [${'T1, '.repeat(Math.floor(n / 4))}\ny`,
    ],
    ['a whitespace run after the RIS-Justiz label', (n: number) => `RIS-Justiz${' '.repeat(n)}x`],
    [
      'breaks throughout after the RIS-Justiz label',
      (n: number) => `RIS-Justiz${'  \r\n'.repeat(Math.floor(n / 4))}RS0022961 [T3`,
    ],
    ['repeated labels', (n: number) => `${'RIS-Justiz '.repeat(Math.floor(n / 11))}RS0022961`],
    ['a whitespace run before the bracket', (n: number) => `RS0022961${' '.repeat(n)}[T3`],
  ])('%s', { timeout: 0 }, async (_shape, build) => {
    searchCaseLaw.mockResolvedValue(zeroHits());
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution(build, {}, 1_250);
  });

  it('a digit run after the prefix, across the full 5k–320k span', { timeout: 0 }, async () => {
    searchCaseLaw.mockResolvedValue(zeroHits());
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution((n) => `RS${'1'.repeat(n)}`, {});
  });
});

describe('risLookupCitation — a year-first gazette cite reads year and number (#50)', () => {
  it('"BGBl I 2018/24" resolves to BGBl. I Nr. 24/2018', async () => {
    const result = await resolveAgainst(searchGazette, 'search-bgblauth-24-2018-part1.json', {
      citation: 'BGBl I 2018/24',
    });
    expect(searchGazette.mock.calls[0]?.[0]).toEqual({
      application: 'BgblAuth',
      number: '24/2018',
      part: 'part1',
    });
    expect(result.found).toBe(true);
    expect(result.kind).toBe('gazette');
    expect(documentNumberOf(result)).toBe('BGBLA_2018_I_24');
    expect(result.resolution_note).toBe(
      'Resolved via ris_search_gazette (BgblAuth) — number "24/2018", part 1.',
    );
  });

  it('"BGBl. II Nr. 2018/24" resolves to BGBl. II Nr. 24/2018', async () => {
    const result = await resolveAgainst(searchGazette, 'search-bgblauth-24-2018-part2.json', {
      citation: 'BGBl. II Nr. 2018/24',
    });
    expect(searchGazette.mock.calls[0]?.[0]).toEqual({
      application: 'BgblAuth',
      number: '24/2018',
      part: 'part2',
    });
    expect(documentNumberOf(result)).toBe('BGBLA_2018_II_24');
  });

  it.each([
    ['BGBl. I 2018/1234', { application: 'BgblAuth', number: '1234/2018', part: 'part1' }],
    ['BGBl. Nr. 1005/1994', { application: 'BgblPdf', number: '1005/1994' }],
    ['BGBl. 1961/194', { application: 'BgblPdf', number: '194/1961' }],
    ['RGBl. 1902/189', { application: 'BgblAlt', number: '189/1902' }],
    ['StGBl. 1945/4', { application: 'BgblPdf', number: '4/1945' }],
    ['StGBl. 1919/4', { application: 'BgblAlt', number: '4/1919' }],
    ['GBlÖ 1938/278', { application: 'BgblAlt', number: '278/1938' }],
  ])('"%s" searches %o', async (citation, params) => {
    searchGazette.mockResolvedValue(zeroHits());
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const result = await risLookupCitation.handler(
      risLookupCitation.input.parse({ citation }),
      ctx,
    );
    expect(result.kind).toBe('gazette');
    expect(searchGazette.mock.calls[0]?.[0]).toEqual(params);
  });

  it('reads a year-first LGBl. cite with a state hint', async () => {
    searchGazette.mockResolvedValue(zeroHits());
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    await risLookupCitation.handler(
      risLookupCitation.input.parse({ citation: 'LGBl. 2026/61', state: 'wien' }),
      ctx,
    );
    expect(searchGazette.mock.calls[0]?.[0]).toEqual({
      application: 'LgblAuth',
      number: '61/2026',
      state: 'wien',
    });
  });

  it('a pair with no four-digit year on either side stays unreadable', async () => {
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const result = await risLookupCitation.handler(
      risLookupCitation.input.parse({ citation: 'BGBl. I 24/18' }),
      ctx,
    );
    expect(searchGazette).not.toHaveBeenCalled();
    expect(result.found).toBe(false);
    expect(result.guidance).toMatch(/^Could not read a gazette number from 'BGBl\. I 24\/18'\./);
  });
});

describe('risLookupCitation — a year-first gazette cite takes no year past the current one', () => {
  /** Resolve `citation` with Austria's clock at `now`, against zero hits. */
  async function at(now: string, input: Record<string, unknown>) {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(now));
    try {
      searchGazette.mockResolvedValue(zeroHits());
      return await lookup(input);
    } finally {
      vi.useRealTimers();
    }
  }

  it('reads Niederösterreich’s systematic "LGBl. 8240/2-0" as no number and year, searching nothing', async () => {
    const result = await at('2026-11-09T12:00:00Z', {
      citation: 'LGBl. 8240/2-0',
      state: 'niederoesterreich',
    });
    expect(searchGazette).not.toHaveBeenCalled();
    expect(result).toEqual({
      found: false,
      kind: 'gazette',
      guidance:
        "Could not read a gazette number from 'LGBl. 8240/2-0'. A gazette citation needs a number and a year — 'BGBl. I Nr. 165/1999', 'BGBl. I 1999 Nr. 165', 'BGBl. Nr. 194/1961', 'RGBl. Nr. 189/1902', or 'LGBl. Nr. 61/2026' with a state hint. Formats: ris_list_reference topic citation_formats. To search without a number, browse with ris_search_gazette published_from/published_to.",
    });
  });

  it('reads the current year as a year, and the next one only once it has begun in Austria', async () => {
    await at('2026-11-09T12:00:00Z', { citation: 'BGBl I 2026/24' });
    expect(searchGazette.mock.calls[0]?.[0]).toEqual({
      application: 'BgblAuth',
      number: '24/2026',
      part: 'part1',
    });

    searchGazette.mockReset();
    const early = await at('2026-12-31T22:30:00Z', { citation: 'BGBl I 2027/24' });
    expect(searchGazette).not.toHaveBeenCalled();
    expect(early.guidance).toMatch(/^Could not read a gazette number from 'BGBl I 2027\/24'\./);

    // 23:30 UTC on 31 December is already 1 January in Vienna.
    await at('2026-12-31T23:30:00Z', { citation: 'BGBl I 2027/24' });
    expect(searchGazette.mock.calls[0]?.[0]).toEqual({
      application: 'BgblAuth',
      number: '24/2027',
      part: 'part1',
    });
  });
});

describe('risLookupCitation — regression guards around year-before-Nr. gazette rewriting (#126)', () => {
  it('keeps "BGBl. Nr. 267/1967, Nr. 17/2026" as first cite 267/1967 and later cite Nr. 17/2026', async () => {
    const result = await resolveAgainst(searchGazette, 'search-bgblpdf-267-1967.json', {
      citation: 'BGBl. Nr. 267/1967, Nr. 17/2026',
    });
    expect(searchGazette).toHaveBeenCalledTimes(1);
    expect(searchGazette.mock.calls[0]?.[0]).toEqual({
      application: 'BgblPdf',
      number: '267/1967',
    });
    expect(result.found).toBe(true);
    expect(result.kind).toBe('gazette');
    expect(result.resolution_note).toBe(
      'Resolved via ris_search_gazette (BgblPdf) — number "267/1967". The entry also cites Nr. 17/2026 — look it up as its own citation.',
    );
  });

  it('keeps "BGBl. 1999 Nr. 165/1999" and "BGBl. Nr. 267/1967, Nr. 17" untouched by adjacent slashes', async () => {
    const redundantYear = await resolveAgainst(
      searchGazette,
      'search-bgblpdf-165-1999-part1.json',
      {
        citation: 'BGBl. 1999 Nr. 165/1999',
      },
    );
    expect(searchGazette.mock.calls[0]?.[0]).toEqual({
      application: 'BgblPdf',
      number: '165/1999',
    });
    expect(redundantYear.found).toBe(true);
    expect(documentNumberOf(redundantYear)).toBe('1999_165_1');

    searchGazette.mockReset();
    const trailingNr = await resolveAgainst(searchGazette, 'search-bgblpdf-267-1967.json', {
      citation: 'BGBl. Nr. 267/1967, Nr. 17',
    });
    expect(searchGazette.mock.calls[0]?.[0]).toEqual({
      application: 'BgblPdf',
      number: '267/1967',
    });
    expect(trailingNr.found).toBe(true);
  });

  it('keeps "ABGB idF BGBl. I 1999 Nr. 165 § 1" as a norm citation for ABGB § 1', async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    const result = await lookup({ citation: 'ABGB idF BGBl. I 1999 Nr. 165 § 1' });
    expect(searchGazette).not.toHaveBeenCalled();
    expect(searchLegislation).toHaveBeenCalledTimes(1);
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      application: 'BrKons',
      sectionFrom: '1',
      sectionTo: '1',
      sectionType: 'Paragraph',
      title: 'ABGB',
    });
    expect(result).toMatchObject({ found: false, kind: 'norm' });
  });

  it('keeps unsupported organ "dRGBl. I 1938 Nr. 1" unresolvable with zero RIS requests', async () => {
    const auto = await lookup({ citation: 'dRGBl. I 1938 Nr. 1' });
    expect(auto).toMatchObject({ found: false, kind: 'unknown' });
    expect(searchGazette).not.toHaveBeenCalled();
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(searchCaseLaw).not.toHaveBeenCalled();

    const forced = await lookup({ citation: 'dRGBl. I 1938 Nr. 1', kind: 'gazette' });
    expect(forced).toMatchObject({ found: false, kind: 'gazette' });
    expect(forced.guidance).toMatch(
      /^Could not read a gazette number from 'dRGBl\. I 1938 Nr\. 1'\./,
    );
    expect(searchGazette).not.toHaveBeenCalled();
  });
});

describe('risLookupCitation — year-before-Nr. gazette citations (#126)', () => {
  // Live-captured RIS OGD v2.6 search responses (verbatim from data.bka.gv.at).
  const CAPTURED_RGBL_427_1916 = {
    OgdSearchResult: {
      OgdDocumentResults: {
        Hits: { '@pageNumber': '1', '@pageSize': '20', '#text': '1' },
        OgdDocumentReference: {
          Data: {
            Metadaten: {
              Technisch: {
                ID: 'rgb1916_0427_01200',
                Applikation: 'BgblAlt',
                Organ: 'BKA (Bundeskanzleramt)',
                ImportTimestamp: {
                  '@xsi:nil': 'true',
                  '@xmlns:xsi': 'http://www.w3.org/2001/XMLSchema-instance',
                },
              },
              Allgemein: {
                DokumentUrl:
                  'https://ogd.ris.bka.gv.at/Dokument.wxe?Abfrage=BgblAlt&Dokumentnummer=rgb1916_0427_01200',
              },
              Bundesrecht: {
                Titel:
                  'Kaiserliche Verordnung über die zeitweilige Einstellung der Wirksamkeit der Geschwornengerichte',
                BgblAlt: {
                  Fundstelle: '427/1916',
                  Kundmachungsorgan:
                    'Reichsgesetzblatt für die im Reichsrath vertretenen Königreiche und Länder',
                  Typ: 'Verordnung',
                  Stueck: '204',
                  Beschlussdatum: '1916-12-27',
                  Kundmachungsdatum: '1916-12-30',
                  Anfangsseite: '1200',
                  AlexUrl:
                    'http://alex.onb.ac.at/cgi-content/alex?aid=rgb&datum=19160004&seite=00001200',
                },
              },
            },
            Dokumentliste: '',
          },
        },
      },
    },
  };

  const CAPTURED_BGBLA_2025_I_98 = {
    OgdSearchResult: {
      OgdDocumentResults: {
        Hits: { '@pageNumber': '1', '@pageSize': '20', '#text': '1' },
        OgdDocumentReference: {
          Data: {
            Metadaten: {
              Technisch: {
                ID: 'BGBLA_2025_I_98',
                Applikation: 'BgblAuth',
                Organ: 'BMF (Bundesministerium für Finanzen)',
                Einbringer: 'BMF (Bundesministerium für Finanzen)',
                ImportTimestamp: {
                  '@xsi:nil': 'true',
                  '@xmlns:xsi': 'http://www.w3.org/2001/XMLSchema-instance',
                },
              },
              Allgemein: {
                DokumentUrl: 'https://ogd.ris.bka.gv.at/eli/bgbl/I/2025/98/20251223',
              },
              Bundesrecht: {
                Kurztitel: 'Betrugsbekämpfungsgesetz 2025 Teil Steuern',
                Titel:
                  'Bundesgesetz, mit dem das Einkommensteuergesetz 1988, das Umsatzsteuergesetz 1994, das Finanzstrafgesetz, das Finanzstrafzusammenarbeitsgesetz, die Bundesabgabenordnung, das Normverbrauchsabgabegesetz, das Kraftfahrgesetz 1967, das COFAG-Neuordnungs- und Abwicklungsgesetz und das Zollrechts-Durchführungsgesetz geändert werden (Betrugsbekämpfungsgesetz 2025 Teil Steuern – BBKG 2025 Teil Steuern)',
                Eli: 'https://www.ris.bka.gv.at/eli/bgbl/I/2025/98/20251223',
                BgblAuth: {
                  Bgblnummer: 'BGBl. I Nr. 98/2025',
                  Teil: 'Teil1',
                  Ausgabedatum: '2025-12-23',
                  Typ: 'Bundesgesetz',
                  Gesetzgebungsperiode: 'XXVIII',
                  DatumNationalrat: '2025-12-10',
                  NummerNationalrat: '55',
                  Regierungsvorlage: { item: '310' },
                  AusschussberichtNationalrat: { item: '333' },
                  DatumBundesrat: '2025-12-18',
                  NummerBundesrat: '985',
                  AusschussberichtBundesrat: { item: '11738' },
                  AlteDokumentnummer: 'BGBLA_2025_I_98',
                },
              },
            },
            Dokumentliste: {
              ContentReference: {
                ContentType: 'MainDocument',
                Name: 'Hauptdokument',
                Urls: {
                  ContentUrl: [
                    {
                      DataType: 'Xml',
                      Url: 'https://ogd.ris.bka.gv.at/Dokumente/BgblAuth/BGBLA_2025_I_98/BGBLA_2025_I_98.xml',
                    },
                    {
                      DataType: 'Html',
                      Url: 'https://ogd.ris.bka.gv.at/Dokumente/BgblAuth/BGBLA_2025_I_98/BGBLA_2025_I_98.html',
                    },
                    {
                      DataType: 'Rtf',
                      Url: 'https://ogd.ris.bka.gv.at/Dokumente/BgblAuth/BGBLA_2025_I_98/BGBLA_2025_I_98.rtf',
                    },
                    {
                      DataType: 'Authentisch',
                      Url: 'https://ogd.ris.bka.gv.at/Dokumente/BgblAuth/BGBLA_2025_I_98/BGBLA_2025_I_98.pdf',
                    },
                  ],
                },
              },
            },
          },
        },
      },
    },
  };

  const CAPTURED_BGBLA_2024_II_12 = {
    OgdSearchResult: {
      OgdDocumentResults: {
        Hits: { '@pageNumber': '1', '@pageSize': '20', '#text': '1' },
        OgdDocumentReference: {
          Data: {
            Metadaten: {
              Technisch: {
                ID: 'BGBLA_2024_II_12',
                Applikation: 'BgblAuth',
                Organ:
                  'BMKOES (Bundesministerium für Kunst, Kultur, öffentlichen Dienst und Sport)',
                Einbringer:
                  'BMKOES (Bundesministerium für Kunst, Kultur, öffentlichen Dienst und Sport)',
                ImportTimestamp: {
                  '@xsi:nil': 'true',
                  '@xmlns:xsi': 'http://www.w3.org/2001/XMLSchema-instance',
                },
              },
              Allgemein: {
                DokumentUrl: 'https://ogd.ris.bka.gv.at/eli/bgbl/II/2024/12/20240115',
              },
              Bundesrecht: {
                Kurztitel: 'EKZ-NPO-Richtlinienverordnung',
                Titel:
                  'Verordnung des Bundesministers für Kunst, Kultur, öffentlichen Dienst und Sport gemäß § 3 Abs. 1 des Bundesgesetzes über einen Energiekostenzuschuss für Non-Profit-Organisationen (EKZ-NPOG) betreffend Richtlinien über die Gewährung von Unterstützungsleistungen an Organisationen gemäß § 1 Abs. 2 leg. cit., welche im Zusammenhang mit den durch die Verwerfungen auf den internationalen Energiemärkten entstandenen Energiekostensteigerungen geboten sind, damit diese Organisationen in die Lage versetzt werden, ihre statutengemäßen Aufgaben weiter zu erbringen (EKZ-NPO-Richtlinienverordnung – EKZ-NPO-RLV)',
                Eli: 'https://www.ris.bka.gv.at/eli/bgbl/II/2024/12/20240115',
                BgblAuth: {
                  Bgblnummer: 'BGBl. II Nr. 12/2024',
                  Teil: 'Teil2',
                  Ausgabedatum: '2024-01-15',
                  Typ: 'Verordnung',
                  AlteDokumentnummer: 'BGBLA_2024_II_12',
                },
              },
            },
            Dokumentliste: {
              ContentReference: {
                ContentType: 'MainDocument',
                Name: 'Hauptdokument',
                Urls: {
                  ContentUrl: [
                    {
                      DataType: 'Xml',
                      Url: 'https://ogd.ris.bka.gv.at/Dokumente/BgblAuth/BGBLA_2024_II_12/BGBLA_2024_II_12.xml',
                    },
                    {
                      DataType: 'Html',
                      Url: 'https://ogd.ris.bka.gv.at/Dokumente/BgblAuth/BGBLA_2024_II_12/BGBLA_2024_II_12.html',
                    },
                    {
                      DataType: 'Rtf',
                      Url: 'https://ogd.ris.bka.gv.at/Dokumente/BgblAuth/BGBLA_2024_II_12/BGBLA_2024_II_12.rtf',
                    },
                    {
                      DataType: 'Authentisch',
                      Url: 'https://ogd.ris.bka.gv.at/Dokumente/BgblAuth/BGBLA_2024_II_12/BGBLA_2024_II_12.pdf',
                    },
                  ],
                },
              },
            },
          },
        },
      },
    },
  };

  const CAPTURED_LGBLA_NI_2016_72 = {
    OgdSearchResult: {
      OgdDocumentResults: {
        Hits: { '@pageNumber': '1', '@pageSize': '20', '#text': '1' },
        OgdDocumentReference: {
          Data: {
            Metadaten: {
              Technisch: {
                ID: 'LGBLA_NI_20160922_72',
                Applikation: 'LgblAuth',
                Organ: 'LReg Niederösterreich',
                ImportTimestamp: {
                  '@xsi:nil': 'true',
                  '@xmlns:xsi': 'http://www.w3.org/2001/XMLSchema-instance',
                },
              },
              Allgemein: {
                DokumentUrl: 'https://ogd.ris.bka.gv.at/eli/lgbl/ni/2016/72/20160922',
              },
              Landesrecht: {
                Kurztitel:
                  'Verordnung über ein wasserwirtschaftliches Regionalprogramm für das Marchfeld',
                Titel:
                  'Verordnung über ein wasserwirtschaftliches Regionalprogramm für das Marchfeld',
                Kundmachungsdatum: '2016-09-22',
                Bundesland: 'Niederösterreich',
                LgblAuth: {
                  Lgblnummer: 'LGBl. Nr. 72/2016',
                  Typ: 'Verordnung',
                  EuropeanLegislationIdentifier:
                    'https://www.ris.bka.gv.at/eli/lgbl/ni/2016/72/20160922',
                },
              },
            },
            Dokumentliste: {
              ContentReference: {
                ContentType: 'MainDocument',
                Name: 'Hauptdokument',
                Urls: {
                  ContentUrl: [
                    {
                      DataType: 'Xml',
                      Url: 'https://ogd.ris.bka.gv.at/Dokumente/LgblAuth/LGBLA_NI_20160922_72/LGBLA_NI_20160922_72.xml',
                    },
                    {
                      DataType: 'Html',
                      Url: 'https://ogd.ris.bka.gv.at/Dokumente/LgblAuth/LGBLA_NI_20160922_72/LGBLA_NI_20160922_72.html',
                    },
                    {
                      DataType: 'Rtf',
                      Url: 'https://ogd.ris.bka.gv.at/Dokumente/LgblAuth/LGBLA_NI_20160922_72/LGBLA_NI_20160922_72.rtf',
                    },
                    {
                      DataType: 'Authentisch',
                      Url: 'https://ogd.ris.bka.gv.at/Dokumente/LgblAuth/LGBLA_NI_20160922_72/LGBLA_NI_20160922_72.pdf',
                    },
                  ],
                },
              },
            },
          },
        },
      },
    },
  };

  it.each<[string, Record<string, unknown>, unknown, Record<string, unknown>, string]>([
    [
      'RGBl. 1916 Nr. 427',
      {},
      CAPTURED_RGBL_427_1916,
      { application: 'BgblAlt', number: '427/1916' },
      'rgb1916_0427_01200',
    ],
    [
      'RGBl. 1916, Nr. 427',
      {},
      CAPTURED_RGBL_427_1916,
      { application: 'BgblAlt', number: '427/1916' },
      'rgb1916_0427_01200',
    ],
    [
      'StGBl. 1918 Nr. 1',
      {},
      fixture('search-bgblalt-1-1918.json'),
      { application: 'BgblAlt', number: '1/1918' },
      'sgb1918_0001_00001',
    ],
    [
      'BGBl. 1920 Nr. 1',
      {},
      fixture('search-bgblalt-1-1920.json'),
      { application: 'BgblAlt', number: '1/1920' },
      'bgb1920_0001_00001',
    ],
    [
      'StGBl. 1945 Nr. 1',
      {},
      fixture('search-bgblpdf-1-1945.json'),
      { application: 'BgblPdf', number: '1/1945' },
      '1945_1_0',
    ],
    [
      'BGBl. I 1999 Nr. 165',
      {},
      fixture('search-bgblpdf-165-1999-part1.json'),
      { application: 'BgblPdf', number: '165/1999', part: 'part1' },
      '1999_165_1',
    ],
    [
      'BGBl. I 2025 Nr. 98',
      {},
      CAPTURED_BGBLA_2025_I_98,
      { application: 'BgblAuth', number: '98/2025', part: 'part1' },
      'BGBLA_2025_I_98',
    ],
    [
      'BGBl. II 2024 Nr. 12',
      {},
      CAPTURED_BGBLA_2024_II_12,
      { application: 'BgblAuth', number: '12/2024', part: 'part2' },
      'BGBLA_2024_II_12',
    ],
    [
      'LGBlNÖ 2016 Nr. 72',
      {},
      CAPTURED_LGBLA_NI_2016_72,
      { application: 'LgblAuth', number: '72/2016', state: 'niederoesterreich' },
      'LGBLA_NI_20160922_72',
    ],
    [
      'LGBl. 2016 Nr. 72',
      { state: 'niederoesterreich' },
      CAPTURED_LGBLA_NI_2016_72,
      { application: 'LgblAuth', number: '72/2016', state: 'niederoesterreich' },
      'LGBLA_NI_20160922_72',
    ],
  ])('"%s" resolves to %s in one request', async (citation, extra, raw, params, expectedId) => {
    searchGazette.mockResolvedValue(parseSearchResponse(raw));
    const result = await lookup({ citation, ...extra });
    expect(searchGazette).toHaveBeenCalledTimes(1);
    expect(searchGazette.mock.calls[0]?.[0]).toEqual(params);
    expect(result.found).toBe(true);
    expect(result.kind).toBe('gazette');
    expect(documentNumberOf(result)).toBe(expectedId);
  });

  it.each([
    'RGBl. 1916 nr. 427',
    'RGBl. 1916 Nr 427',
    'RGBl. 1916 NR 427',
    'RGBl. 1916,Nr.427',
    'RGBl. 1916 Nr.427',
    'RGBl. 1916,  nr.   427',
  ])('handles case, dot, and comma spacing variant "%s"', async (citation) => {
    searchGazette.mockResolvedValue(parseSearchResponse(CAPTURED_RGBL_427_1916));
    const result = await lookup({ citation });
    expect(searchGazette).toHaveBeenCalledTimes(1);
    expect(searchGazette.mock.calls[0]?.[0]).toEqual({
      application: 'BgblAlt',
      number: '427/1916',
    });
    expect(documentNumberOf(result)).toBe('rgb1916_0427_01200');
  });

  it('resolves "BGBl. I 1999 Nr. 165 idF BGBl. I 2001 Nr. 1" to 1999_165_1 and names BGBl. I 1/2001 (idF) on both surfaces', async () => {
    searchGazette.mockResolvedValue(page('search-bgblpdf-165-1999-part1.json'));
    const wire = await runToolContract(risLookupCitation, {
      citation: 'BGBl. I 1999 Nr. 165 idF BGBl. I 2001 Nr. 1',
    });
    expect(searchGazette).toHaveBeenCalledTimes(1);
    expect(searchGazette.mock.calls[0]?.[0]).toEqual({
      application: 'BgblPdf',
      number: '165/1999',
      part: 'part1',
    });
    const data = risLookupCitation.output.parse(wire.structuredContent);
    expect(data.found).toBe(true);
    expect(data.kind).toBe('gazette');
    expect(data.record?.document_number).toBe('1999_165_1');
    expect(data.resolution_note).toBe(
      'Resolved via ris_search_gazette (BgblPdf) — number "165/1999", part 1. The entry also cites BGBl. I 1/2001 (idF) — look it up as its own citation.',
    );
    const text = contentText(wire);
    expect(readCommonMark(text)).toContain(data.resolution_note!);
    expectRecordRendered(text, data.record!);
  });

  it('preserves state-organ override, missing-state guidance, zero-hit guidance, and partless ambiguity on both surfaces', async () => {
    // Organ overrides disagreeing state hint.
    searchGazette.mockResolvedValue(parseSearchResponse(CAPTURED_LGBLA_NI_2016_72));
    const overridden = await lookup({ citation: 'LGBlNÖ 2016 Nr. 72', state: 'wien' });
    expect(searchGazette.mock.calls[0]?.[0]).toEqual({
      application: 'LgblAuth',
      number: '72/2016',
      state: 'niederoesterreich',
    });
    expect(overridden.resolution_note).toContain(
      'The organ names Niederösterreich, so state wien was not applied.',
    );

    // LGBl. without state returns needs-state guidance without calling RIS.
    searchGazette.mockReset();
    const missingState = await runToolContract(risLookupCitation, {
      citation: 'LGBl. 2016 Nr. 72',
    });
    expect(searchGazette).not.toHaveBeenCalled();
    const missingData = risLookupCitation.output.parse(missingState.structuredContent);
    expect(missingData.found).toBe(false);
    expect(missingData.kind).toBe('gazette');
    expect(missingData.guidance).toContain('Cannot resolve LGBl. Nr. 72/2016 without a state');
    expect(readCommonMark(contentText(missingState))).toContain(missingData.guidance!);

    // Zero-hit miss on both surfaces.
    searchGazette.mockResolvedValue(zeroHits());
    const empty = await runToolContract(risLookupCitation, { citation: 'BGBl. I 1999 Nr. 999' });
    const emptyData = risLookupCitation.output.parse(empty.structuredContent);
    expect(emptyData.found).toBe(false);
    expect(emptyData.kind).toBe('gazette');
    expect(emptyData.guidance).toContain('No gazette entry for 999/1999 in BgblPdf.');
    expect(readCommonMark(contentText(empty))).toContain(emptyData.guidance!);

    // Partless post-1997 BGBl. ambiguity preserved.
    searchGazette.mockResolvedValue(page('search-bgblpdf-50-1999.json'));
    const ambiguous = await runToolContract(risLookupCitation, { citation: 'BGBl. 1999 Nr. 50' });
    const ambiguousData = risLookupCitation.output.parse(ambiguous.structuredContent);
    expect(ambiguousData.found).toBe(false);
    expect(ambiguousData.kind).toBe('gazette');
    expect(ambiguousData.guidance).toContain('50/1999');
    expect(readCommonMark(contentText(ambiguous))).toContain(ambiguousData.guidance!);
  });

  it('recognizes year-before-Nr. in amending-act Roman-Artikel clauses and misspelled BGBI before idF', async () => {
    searchGazette.mockResolvedValue(zeroHits());
    const auto = await lookup({ citation: 'AngG idF BGBl. I 1999 Nr. 165 ArtII' });
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(auto).toMatchObject({ found: false, kind: 'gazette' });
    expect(searchGazette.mock.calls[0]?.[0]).toEqual({
      application: 'BgblPdf',
      number: '165/1999',
      part: 'part1',
    });

    const norm = await lookup({
      citation: 'AngG idF BGBl. I 1999 Nr. 165 ArtII',
      kind: 'norm',
    });
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(norm).toEqual({
      found: false,
      kind: 'norm',
      guidance: UNREADABLE_NORM('AngG idF BGBl. I 1999 Nr. 165 ArtII'),
    });

    searchGazette.mockReset();
    searchGazette.mockResolvedValue(zeroHits());
    const typo = await lookup({
      citation: '4. COVID-19-SchutzmaßnahmenV BGBI II 2021 Nr. 58 idF BGBl II 111/2021 §2',
    });
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(typo).toMatchObject({ found: false, kind: 'gazette' });
    expect(searchGazette.mock.calls[0]?.[0]).toEqual({
      application: 'BgblAuth',
      number: '58/2021',
      part: 'part2',
    });
  });

  it('keeps an unread first organ unread when a later cite uses year-before-Nr.', async () => {
    const result = await lookup({
      citation: 'dRGBl. I 1938 Nr. 1 aufgehoben durch BGBl. 1957 Nr. 253',
    });
    expect(searchGazette).not.toHaveBeenCalled();
    expect(result.found).toBe(false);
    expect(result.kind).toBe('gazette');
    expect(result.guidance).toContain(
      "'dRGBl. I 1/1938' is not a gazette citation this lookup reads",
    );
    expect(result.guidance).toContain(
      'The entry also cites BGBl. 253/1957 (aufgehoben durch) — look it up as its own citation.',
    );
  });

  it('enforces the 1848 through current Austrian year bounds and does not let a rejected year shadow a valid later match', async () => {
    async function at(now: string, input: Record<string, unknown>) {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(now));
      try {
        searchGazette.mockResolvedValue(zeroHits());
        return await lookup(input);
      } finally {
        vi.useRealTimers();
      }
    }

    // 1847 is below 1848: not rewritten, zero requests.
    const tooOld = await at('2026-11-09T12:00:00Z', { citation: 'RGBl. 1847 Nr. 1' });
    expect(searchGazette).not.toHaveBeenCalled();
    expect(tooOld).toMatchObject({ found: false, kind: 'gazette' });
    expect(tooOld.guidance).toMatch(/^Could not read a gazette number from 'RGBl\. 1847 Nr\. 1'\./);

    // 1848 is the lower bound: rewritten.
    await at('2026-11-09T12:00:00Z', { citation: 'RGBl. 1848 Nr. 1' });
    expect(searchGazette.mock.calls[0]?.[0]).toEqual({ application: 'BgblAlt', number: '1/1848' });

    // Out-of-range systematic number: not rewritten, zero requests.
    searchGazette.mockReset();
    const systematic = await at('2026-11-09T12:00:00Z', {
      citation: 'LGBl. 8240 Nr. 2',
      state: 'niederoesterreich',
    });
    expect(searchGazette).not.toHaveBeenCalled();
    expect(systematic.guidance).toMatch(
      /^Could not read a gazette number from 'LGBl\. 8240 Nr\. 2'\./,
    );

    // Current-year upper bound flips at Vienna midnight (23:00 UTC in winter).
    searchGazette.mockReset();
    const beforeNewYear = await at('2026-12-31T22:30:00Z', { citation: 'BGBl. I 2027 Nr. 1' });
    expect(searchGazette).not.toHaveBeenCalled();
    expect(beforeNewYear.guidance).toMatch(
      /^Could not read a gazette number from 'BGBl\. I 2027 Nr\. 1'\./,
    );

    await at('2026-12-31T23:30:00Z', { citation: 'BGBl. I 2027 Nr. 1' });
    expect(searchGazette.mock.calls[0]?.[0]).toEqual({
      application: 'BgblAuth',
      number: '1/2027',
      part: 'part1',
    });

    // A rejected earlier year (1700) does not shadow a valid match immediately after it.
    searchGazette.mockReset();
    await at('2026-11-09T12:00:00Z', { citation: 'BGBl. I 1700 Nr. 1999 Nr. 165' });
    expect(searchGazette.mock.calls[0]?.[0]).toEqual({
      application: 'BgblPdf',
      number: '165/1999',
      part: 'part1',
    });
  });
});

describe('risLookupCitation — the accepted forms are advertised (#50)', () => {
  it('names the court-prefixed, ECLI, and year-first forms in the description and citation field', () => {
    const citationField = risLookupCitation.input.shape.citation.description ?? '';
    for (const surface of [risLookupCitation.description, citationField]) {
      expect(surface).toContain('VfGH G 13/2025');
      expect(surface).toContain('ECLI:AT:VFGH:2026:G13.2025');
      expect(surface).toContain('BGBl I 2018/24');
    }
  });

  // The handler side of both rules is pinned in the #50 court-prefix and ECLI suites above.
  it('states on court that an ECLI’s own segment outranks the hint and a leading court name does not', () => {
    const courtField = risLookupCitation.input.shape.court.description ?? '';
    expect(courtField).toContain('An ECLI’s own court segment takes precedence');
    expect(courtField).toContain('and a leading court name');
  });

  it('names the VwGH Rechtssatz ordinal and the set-aside paragraph number (#113)', () => {
    const caseNumber = RIS_CITATION_FORMATS.find((format) => format.kind === 'case_number');
    for (const surface of [
      risLookupCitation.description,
      risLookupCitation.input.shape.citation.description ?? '',
      caseNumber?.description ?? '',
    ]) {
      expect(surface).toContain('Ra 2023/21/0160 RS 3');
    }
    expect(caseNumber?.examples).toContain('Ra 2023/21/0160 RS 3');
    for (const surface of [risLookupCitation.description, caseNumber?.resolvesVia ?? '']) {
      expect(surface).toContain('rechtssatz_ordinal');
      expect(surface).toContain('Rz 31');
    }
  });

  it('names the VwGH E|B [VS] <date> citation form (#118)', () => {
    const caseNumber = RIS_CITATION_FORMATS.find((format) => format.kind === 'case_number');
    for (const surface of [
      risLookupCitation.description,
      risLookupCitation.input.shape.citation.description ?? '',
      caseNumber?.description ?? '',
    ]) {
      expect(surface).toContain('2006/08/0319 E 19. Dezember 2007');
    }
    expect(caseNumber?.examples).toContain('2006/08/0319 E 19. Dezember 2007 RS 2');
    expect(caseNumber?.examples).toContain('Ra 2023/21/0101 B 09.02.2026');
    for (const surface of [risLookupCitation.description, caseNumber?.resolvesVia ?? '']) {
      expect(surface).toContain('ErkenntnisVS');
      expect(surface).toContain('BeschlussVS');
    }
  });

  it('names the year-before-Nr. gazette form in the description, citation field, gazetteFormatGuidance, and citation_formats (#126)', async () => {
    const gazette = RIS_CITATION_FORMATS.find((format) => format.kind === 'gazette');
    const citationField = risLookupCitation.input.shape.citation.description ?? '';
    expect(risLookupCitation.description).toContain('BGBl. I 1999 Nr. 165');
    expect(risLookupCitation.description).toContain('RGBl. 1916 Nr. 427');
    expect(citationField).toContain('RGBl. 1916 Nr. 427');
    expect(gazette?.description).toContain('RGBl. 1916 Nr. 427');
    expect(gazette?.description).toContain('BGBl. I 1999 Nr. 165');
    expect(gazette?.examples).toContain('BGBl. I 1999 Nr. 165');
    expect(gazette?.examples).toContain('RGBl. 1916 Nr. 427');
    const miss = await lookup({ citation: 'BGBl. ohne Nummer' });
    expect(miss.guidance).toContain('BGBl. I 1999 Nr. 165');
  });

  it('names them in the unclassifiable-citation guidance too', async () => {
    const ctx = createMockContext({ errors: risLookupCitation.errors });
    const result = await risLookupCitation.handler(
      risLookupCitation.input.parse({ citation: '42/2020' }),
      ctx,
    );
    expect(result.guidance).toContain('VfGH G 13/2025');
    expect(result.guidance).toContain('ECLI:AT:VFGH:2026:G13.2025');
  });
});

describe('risLookupCitation — the case-number, ECLI, and gazette parsers stay linear in the citation length (#49, #50)', () => {
  it.each([
    ['a digit run after a register letter', (n: number) => `G${'1'.repeat(n)}`],
    ['a digit run after a gazette prefix', (n: number) => `BGBl. I Nr. ${'1'.repeat(n)}`],
    ['a digit run before a gazette slash', (n: number) => `BGBl. I ${'1'.repeat(n)}/24`],
    ['a whitespace run after a court prefix', (n: number) => `VfGH${' '.repeat(n)}G 13/2025`],
    ['repeated court prefixes', (n: number) => `${'VfGH '.repeat(Math.floor(n / 5))}G13/2025`],
    ['a whitespace run before a gazette slash', (n: number) => `BGBl. I Nr. 24${' '.repeat(n)}x`],
    [
      'an ECLI with a long identifier',
      (n: number) => `ECLI:AT:VFGH:2026:${'G1.'.repeat(Math.floor(n / 3))}`,
    ],
    ['an ECLI with a long court segment', (n: number) => `ECLI:AT:OGH${'0'.repeat(n)}:2026:G1`],
    ['repeated ECLI openers', (n: number) => 'ECLI:'.repeat(Math.floor(n / 5))],
  ])('%s', { timeout: 0 }, async (_shape, build) => {
    searchCaseLaw.mockResolvedValue(zeroHits());
    searchGazette.mockResolvedValue(zeroHits());
    await expectLinearResolution(build, { state: 'wien' });
  });

  it.each([
    [
      'a long list with a final break',
      (n: number) => `§§ 1${', 2'.repeat(Math.floor(n / 3))}\nDSG`,
    ],
    [
      'a second law after a long list',
      (n: number) => `§§ 1${', 2'.repeat(Math.floor(n / 3))} DSG & § 8 ABGB`,
    ],
    [
      'line breaks before a joined law',
      (n: number) => `§§ 1 und 2 DSG -${' \r\n'.repeat(Math.floor(n / 3))}§ 3 ABGB`,
    ],
    [
      'joined paragraphs across lines',
      (n: number) => `§ 2 Abs 1${' und\r\n2'.repeat(Math.floor(n / 7))} DSG`,
    ],
    ['a long range start', (n: number) => `§§ ${'1'.repeat(n)}–2 DSG`],
    [
      'a leading date with a gap',
      (n: number) => `VwGH 27.${' '.repeat(n)}Juni 2022, Ra 2021/03/0328`,
    ],
    [
      'a GZ label with line breaks',
      (n: number) => `GZ:${' \r\n'.repeat(Math.floor(n / 3))}2026-0.863.263`,
    ],
    ['parentheses around a date', (n: number) => `OGH 6 Ob 56/21k ${'('.repeat(n)}22.1.2022)`],
  ])('%s (#156, #159, #163)', { timeout: 0 }, async (_shape, build) => {
    searchCaseLaw.mockResolvedValue(zeroHits());
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution(build, {});
  });

  it.each([
    [
      'repeated spaced letters in a list',
      (n: number) => `§§ 1${', 2 a'.repeat(Math.floor(n / 5))} KSchG`,
    ],
    [
      'repeated dotted i. V. m. joiners',
      (n: number) => `§§ 1${' i. V. m. 2'.repeat(Math.floor(n / 11))} ABGB`,
    ],
    [
      'repeated unclosed i. v. runs before a law',
      (n: number) => `ABGB § 1${' i. v. '.repeat(Math.floor(n / 7))}KSchG § 2`,
    ],
    [
      'a whitespace gap inside i. ... v. m.',
      (n: number) => `ABGB § 1 i.${' '.repeat(n)}v. m. KSchG § 2`,
    ],
    [
      'repeated u. joiners with no provision',
      (n: number) => `ABGB § 1${' u. '.repeat(Math.floor(n / 4))}x`,
    ],
    [
      'repeated bzw. joiners with no provision',
      (n: number) => `ABGB § 1${' bzw. '.repeat(Math.floor(n / 6))}x`,
    ],
    [
      'repeated sub-provisions with ff.',
      (n: number) => `§ 1${' Abs 2 ff.'.repeat(Math.floor(n / 10))} DSG`,
    ],
    [
      'a leading date followed by GZ and a whitespace gap',
      (n: number) => `DSB 21.10.2026, GZ:${' '.repeat(n)}2026-0.863.263`,
    ],
    ['a long line ending in a break', (n: number) => `${'§1 x'.repeat(Math.floor(n / 4))}\ny`],
    [
      'trailing line breaks after a list',
      (n: number) => `§§ 1 und 2 DSG${'  \r\n'.repeat(Math.floor(n / 4))}`,
    ],
  ])('%s (#168, #169)', { timeout: 0 }, async (_shape, build) => {
    searchCaseLaw.mockResolvedValue(zeroHits());
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution(build, {});
  });

  // What follows a VwGH number (#113): an ordinal or a paragraph number, read off the end.
  it.each([
    ['a whitespace run after the number', (n: number) => `Ra 2023/21/0160${' '.repeat(n)}x`],
    ['a comma, then a whitespace run', (n: number) => `Ra 2023/21/0160,${' '.repeat(n)}x`],
    ['a whitespace run, then a comma', (n: number) => `Ra 2023/21/0160${' '.repeat(n)},x`],
    ['repeated commas', (n: number) => `Ra 2023/21/0160${', '.repeat(Math.floor(n / 2))}RS`],
    ['repeated RS openers', (n: number) => `Ra 2023/21/0160${' RS'.repeat(Math.floor(n / 3))}`],
    [
      'repeated Rechtssatz openers',
      (n: number) => `Ra 2023/21/0160${' Rechtssatz'.repeat(Math.floor(n / 11))}`,
    ],
    [
      'a whitespace run after "Rechtssatz"',
      (n: number) => `Ra 2023/21/0160 Rechtssatz${' '.repeat(n)}x`,
    ],
    ['a digit run before an RS opener', (n: number) => `${'1'.repeat(n)}RS`],
    ['a digit run after "Rz"', (n: number) => `Ra 2023/21/0160 Rz ${'1'.repeat(n)}x`],
    ['a whitespace run before "bis"', (n: number) => `Ra 2023/21/0160 Rz 15${' '.repeat(n)}bis x`],
    ['a whitespace run after "bis"', (n: number) => `Ra 2023/21/0160 Rz 15 bis${' '.repeat(n)}x`],
    [
      'one long line ending in a break after the number',
      (n: number) => `Ra 2023/21/0160 ${'x'.repeat(n)}\ny`,
    ],
    [
      'breaks throughout before an ordinal',
      (n: number) => `Ra 2023/21/0160${'  \r\n'.repeat(Math.floor(n / 4))}RS 3`,
    ],
    // VwGH E|B [VS] <date> (#118): worst-case prefix runs, whitespace runs, and line-break shapes.
    [
      'repeated E prefixes with no valid date',
      (n: number) => `Ra 2023/21/0160${' E '.repeat(Math.floor(n / 3))}x`,
    ],
    [
      'repeated B prefixes with no valid date',
      (n: number) => `Ra 2023/21/0160${' B '.repeat(Math.floor(n / 3))}x`,
    ],
    [
      'repeated E VS prefixes with no valid date',
      (n: number) => `Ra 2023/21/0160${' E VS '.repeat(Math.floor(n / 6))}x`,
    ],
    [
      'a whitespace run before E and a valid date',
      (n: number) => `Ra 2023/21/0160${' '.repeat(n)}E 19. Dezember 2007`,
    ],
    [
      'a whitespace run between E and the date',
      (n: number) => `Ra 2023/21/0160 E${' '.repeat(n)}19. Dezember 2007`,
    ],
    ['a digit run after E', (n: number) => `Ra 2023/21/0160 E ${'1'.repeat(n)}`],
    [
      'a long non-month word before a four-digit year',
      (n: number) => `Ra 2023/21/0160 E 19. ${'x'.repeat(n)} 2007`,
    ],
    [
      'breaks throughout before E and a valid date',
      (n: number) => `Ra 2023/21/0160${'  \r\n'.repeat(Math.floor(n / 4))}E 19. Dezember 2007`,
    ],
  ])('%s, after a VwGH number', { timeout: 0 }, async (_shape, build) => {
    searchCaseLaw.mockResolvedValue(zeroHits());
    await expectLinearResolution(build, { court: 'vwgh' });
  });

  it.each([
    [
      'repeated section-sign lines ending in a newline',
      (n: number) => `${'§1 x'.repeat(Math.floor(n / 4))}\ny`,
    ],
    ['repeated CRLF whitespace breaks', (n: number) => '  \r\n'.repeat(Math.floor(n / 4))],
  ])('%s, forced through vwgh case_number (#118)', { timeout: 0 }, async (_shape, build) => {
    searchCaseLaw.mockResolvedValue(zeroHits());
    await expectLinearResolution(build, { court: 'vwgh', kind: 'case_number' });
  });

  // Year-before-"Nr." gazette rewrite (#126): repeated prefixes, comma/space runs, slash guards, and line breaks.
  it.each([
    [
      'repeated "1999 Nr." with trailing spaces',
      (n: number) => `BGBl. I ${'1999 Nr.   '.repeat(Math.floor(n / 11))}`,
    ],
    [
      'repeated "1999 Nr." followed by a non-digit',
      (n: number) => `BGBl. I ${'1999 Nr. x '.repeat(Math.floor(n / 11))}`,
    ],
    [
      'a whitespace run after "1999 Nr." with no number',
      (n: number) => `BGBl. I 1999 Nr.${' '.repeat(n)}x`,
    ],
    [
      'repeated "2000,   " runs without Nr.',
      (n: number) => `BGBl. I ${'2000,   '.repeat(Math.floor(n / 8))}`,
    ],
    [
      'repeated "1999   " runs without Nr.',
      (n: number) => `BGBl. I ${'1999   '.repeat(Math.floor(n / 7))}`,
    ],
    [
      'a whitespace run between "/" and "1999 Nr. 1"',
      (n: number) => `BGBl. I 1/${' '.repeat(n)}1999 Nr. 1`,
    ],
    [
      'a whitespace run between "1999 Nr. 1" and "/"',
      (n: number) => `BGBl. I 1999 Nr. 1${' '.repeat(n)}/2000`,
    ],
    [
      'repeated section-sign lines ending in a newline',
      (n: number) => `${'§1 x'.repeat(Math.floor(n / 4))}\ny`,
    ],
    ['repeated CRLF whitespace breaks', (n: number) => '  \r\n'.repeat(Math.floor(n / 4))],
  ])('%s, forced through gazette (#126)', { timeout: 0 }, async (_shape, build) => {
    searchGazette.mockResolvedValue(zeroHits());
    await expectLinearResolution(build, { kind: 'gazette' });
  });
});

describe('risLookupCitation — the norm and collection parsers stay linear in the citation length', () => {
  /*
   * Each shape made a parser rescan the rest of the citation from every position it tried: a
   * whitespace run behind an abbreviation, a run of section signs, and — since `.` stops at a
   * line break — every § or Artikel cite and the collection rest before a line break the
   * citation carries inside it.
   */
  it.each([
    ['a whitespace run inside a norm cite', 'norm', (n: number) => `A${' '.repeat(n)}x`],
    ['a run of section signs', 'auto', (n: number) => '§'.repeat(n)],
    [
      'repeated section cites before a line break',
      'auto',
      (n: number) => `${'§1 x'.repeat(Math.floor(n / 4))}\ny`,
    ],
    [
      'repeated Artikel cites before a line break',
      'norm',
      (n: number) => `A ${'art1 x '.repeat(Math.floor(n / 7))}\ny`,
    ],
    [
      'a collection cite with a whitespace run before a line break',
      'auto',
      (n: number) => `VwSlg${' '.repeat(n)}\nx\ny`,
    ],
    [
      'one long shortened law name ending in a line break (#141)',
      'norm',
      (n: number) => `${'aG-'.repeat(Math.floor(n / 3))}aG\n§1`,
    ],
    [
      'line breaks throughout a shortened law name (#141)',
      'norm',
      (n: number) => `Krnt${'  \r\n'.repeat(Math.floor(n / 4))}JagdG 2000 §1`,
    ],
  ] as const)('%s', { timeout: 0 }, async (_shape, kind, build) => {
    searchCaseLaw.mockResolvedValue(zeroHits());
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution(build, { kind });
  });

  // The spaced-digit shape stays below the input size where Bun's regex engine switches modes.
  it('a court prefix before a run of spaced digits', { timeout: 0 }, async () => {
    searchCaseLaw.mockResolvedValue(zeroHits());
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution((n) => `VfGH ${'1 '.repeat(Math.floor(n / 2))}`, {}, 1_250);
  });

  it('a court prefix before a digit run, across the full 5k–320k span', {
    timeout: 0,
  }, async () => {
    searchCaseLaw.mockResolvedValue(zeroHits());
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution((n) => `VfGH ${'1'.repeat(n)}`, {});
  });

  it('reads a line break inside a citation as a space', async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    await risLookupCitation.handler(
      risLookupCitation.input.parse({ citation: '§ 6\nDSG\r\n2000' }),
      createMockContext({ errors: risLookupCitation.errors }),
    );
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      sectionFrom: '6',
      title: 'DSG 2000',
    });
  });
});

describe('risLookupCitation — a "list them" recipe reproduces the search that matched (#64)', () => {
  /**
   * The search-tool call a note or guidance closes with, read the way a caller copies it: the
   * tool name, then `key: value` pairs — a quoted value parsed as JSON, a bare one as a code.
   */
  function recipeOf(text: string | undefined): { input: Record<string, string>; tool: string } {
    const match = /(?:list them with|All matches:) (ris_\w+)(?: (.+))?\.$/.exec(text ?? '');
    if (match?.[1] === undefined) throw new Error(`no search recipe in: ${text}`);
    const input: Record<string, string> = {};
    for (const [, key, value] of (match[2] ?? '').matchAll(/(\w+): ("(?:[^"\\]|\\.)*"|[^,\s]+)/g)) {
      if (key !== undefined && value !== undefined) {
        input[key] = value.startsWith('"') ? (JSON.parse(value) as string) : value;
      }
    }
    return { input, tool: match[1] };
  }

  /** A built upstream request minus its paging — page and page size slice the set, never pick it. */
  function matchedSet({ controller, params }: RisRequest): Record<string, string> {
    const { DokumenteProSeite: _pageSize, Seitennummer: _page, ...filter } = params;
    return { controller, ...filter };
  }

  /**
   * Run the recipe in `text` through its search tool's own input schema and handler, and
   * assert the upstream request it builds selects the same documents as the lookup's routed
   * search the text counted — its last by default; a case-law `call` index names another.
   */
  async function expectRecipeReproduces(text: string | undefined, call = -1): Promise<void> {
    const { input, tool } = recipeOf(text);
    let lookup: RisRequest;
    let recipe: RisRequest;
    if (tool === 'ris_search_case_law') {
      lookup = buildCaseLawRequest(searchCaseLaw.mock.calls.at(call)?.[0]);
      searchCaseLaw.mockClear();
      await risSearchCaseLaw.handler(
        risSearchCaseLaw.input.parse(input),
        createMockContext({ errors: risSearchCaseLaw.errors }),
      );
      recipe = buildCaseLawRequest(searchCaseLaw.mock.calls[0]?.[0]);
    } else if (tool === 'ris_search_legislation') {
      lookup = buildLegislationRequest(searchLegislation.mock.calls.at(-1)?.[0]);
      searchLegislation.mockClear();
      await risSearchLegislation.handler(
        risSearchLegislation.input.parse(input),
        createMockContext({ errors: risSearchLegislation.errors }),
      );
      recipe = buildLegislationRequest(searchLegislation.mock.calls[0]?.[0]);
    } else if (tool === 'ris_search_gazette') {
      lookup = buildGazetteRequest(searchGazette.mock.calls.at(-1)?.[0]);
      searchGazette.mockClear();
      await risSearchGazette.handler(
        risSearchGazette.input.parse(input),
        createMockContext({ errors: risSearchGazette.errors }),
      );
      recipe = buildGazetteRequest(searchGazette.mock.calls[0]?.[0]);
    } else {
      throw new Error(`unexpected recipe tool ${tool}`);
    }
    expect(matchedSet(recipe)).toEqual(matchedSet(lookup));
  }

  it('case number: court plus case_number, the court prefix stripped', async () => {
    const result = await resolveAgainst(searchCaseLaw, 'search-vfgh-g13-2025-both.json', {
      citation: 'VfGH G 13/2025',
    });
    await expectRecipeReproduces(result.resolution_note);
  });

  it('case number: the candidate court that resolved, not the first one probed', async () => {
    searchCaseLaw
      .mockResolvedValueOnce(zeroHits())
      .mockResolvedValue(pageCarrying('search-vfgh.json', '2025-0.934.677'));
    const result = await risLookupCitation.handler(
      risLookupCitation.input.parse({ citation: '2025-0.934.677' }),
      createMockContext({ errors: risLookupCitation.errors }),
    );
    expect(result.resolution_note).toContain(
      'list them with ris_search_case_law court: dok, case_number: "2025-0.934.677".',
    );
    await expectRecipeReproduces(result.resolution_note);
  });

  it.each([
    ['VfSlg 19.632/2012', 'search-vfgh.json', 'court: vfgh, collection_number: "19.632"'],
    [
      'VwSlg 8000 A/1971',
      'search-vwgh-collection-span.json',
      'court: vwgh, collection_number: "VwSlg 8000 A*"',
    ],
  ])(
    'Sammlungsnummer %s: court plus the collection_number filter sent',
    async (citation, name, recipe) => {
      const result = await resolveAgainst(searchCaseLaw, name, { citation });
      expect(result.resolution_note).toContain(
        `more matched — list them with ris_search_case_law ${recipe}.`,
      );
      await expectRecipeReproduces(result.resolution_note);
    },
  );

  it('norm: title, the section range and type, and the in-force date applied', async () => {
    const result = await resolveAgainst(searchLegislation, 'search-brkons-celex.json', {
      citation: '§ 6 DSG',
    });
    await expectRecipeReproduces(result.resolution_note);
  });

  it.each([
    [
      { citation: 'Art 10 B-VG', in_force_as_of: '2020-01-01' },
      'search-brkons-bvg-article-10.json',
      'title: "B-VG", section_from: "10", section_to: "10", section_type: Artikel, in_force_as_of: "2020-01-01"',
    ],
    [
      { citation: '§ 1 BO für Wien', in_force_as_of: '2026-10-17', state: 'wien' },
      'search-lrkons-bo-wien-section-1.json',
      'title: "BO für Wien", section_from: "1", section_to: "1", section_type: Paragraph, in_force_as_of: "2026-10-17", scope: wien',
    ],
    [
      { citation: 'ABGB', in_force_as_of: '2026-10-17' },
      'search-brkons-celex.json',
      'title: "ABGB", in_force_as_of: "2026-10-17"',
    ],
  ])('norm %o: an Artikel, a state law, and a bare abbreviation', async (input, name, recipe) => {
    const result = await resolveAgainst(searchLegislation, name, input);
    expect(result.resolution_note).toContain(`list them with ris_search_legislation ${recipe}.`);
    await expectRecipeReproduces(result.resolution_note);
  });

  it.each([
    ['BGBl. II Nr. 171/2026', 'search-bgblauth-celex.json', 'number: "171/2026", part: part2'],
    ['BGBl. I Nr. 165/1999', 'search-bgblpdf-celex.json', 'number: "165/1999", part: part1'],
    ['GBlÖ Nr. 49/1940', 'search-bgblalt.json', 'number: "49/1940"'],
  ])(
    'federal gazette %s: number, plus the part when one was cited',
    async (citation, name, recipe) => {
      const result = await resolveAgainst(searchGazette, name, { citation });
      expect(result.resolution_note).toContain(`list them with ris_search_gazette ${recipe}.`);
      await expectRecipeReproduces(result.resolution_note);
    },
  );

  it('state gazette: number and scope, resolved in LgblAuth', async () => {
    const result = await resolveAgainst(searchGazette, 'search-lgblauth.json', {
      citation: 'LGBl. Nr. 62/2026',
      state: 'salzburg',
    });
    await expectRecipeReproduces(result.resolution_note);
  });

  it('state gazette: number, scope, and state_era legacy when the legacy Lgbl probe resolved', async () => {
    searchGazette.mockResolvedValueOnce(zeroHits()).mockResolvedValue(page('search-lgblauth.json'));
    const result = await risLookupCitation.handler(
      risLookupCitation.input.parse({ citation: 'LGBl. Nr. 158/2013', state: 'tirol' }),
      createMockContext({ errors: risLookupCitation.errors }),
    );
    await expectRecipeReproduces(result.resolution_note);
  });

  it('ECLI: court plus the quoted ECLI as query', async () => {
    const result = await resolveAgainst(searchCaseLaw, 'search-ecli-vfgh-g13-2025.json', {
      citation: 'ECLI:AT:VFGH:2026:G13.2025',
    });
    await expectRecipeReproduces(result.resolution_note);
  });

  it('the VwSlg part-letter collision names the collection_number filter it matched with', async () => {
    const result = await resolveAgainst(searchCaseLaw, 'search-vwgh-collection-span.json', {
      citation: 'VwSlg 8000',
    });
    expect(result.guidance).toMatch(
      /All matches: ris_search_case_law court: vwgh, collection_number: "VwSlg 8000 \*"\.$/,
    );
    await expectRecipeReproduces(result.guidance);
  });

  it.each([
    // A yearless VfSlg number naming two decisions, and a cited year no match carries (#90, #100).
    ['VfSlg 8', 'search-vfgh-vfslg-8-both.json', 'court: vfgh, collection_number: "8"'],
    [
      'VfSlg 19.632/2020',
      'search-vfgh-vfslg-19632-both.json',
      'court: vfgh, collection_number: "19.632"',
    ],
  ])(
    'the collection miss for %s names the collection_number filter it matched with',
    async (citation, name, recipe) => {
      const result = await resolveAgainst(searchCaseLaw, name, { citation });
      expect(result.guidance).toContain(`All matches: ris_search_case_law ${recipe}.`);
      await expectRecipeReproduces(result.guidance);
    },
  );

  // A default answer stays queued behind the two lookup searches for the recipe's own search.
  it('the VwSlg year miss names the first search’s filter, the one whose matches it lists (#99)', async () => {
    searchCaseLaw
      .mockResolvedValue(zeroHits())
      .mockResolvedValueOnce(page('search-vwgh-vwslg-18000-a.json'))
      .mockResolvedValueOnce(page('search-vwgh-vwslg-fallback-18000-2020.json'));
    const result = await lookup({ citation: 'VwSlg 18.000 A/2020' });
    expect(searchCaseLaw).toHaveBeenCalledTimes(2);
    expect(result.guidance).toContain(
      'All matches: ris_search_case_law court: vwgh, collection_number: "VwSlg 18000 A*".',
    );
    await expectRecipeReproduces(result.guidance, 0);
  });

  it('a VwSlg fallback resolution names the second search: "*<n>*" plus the year window (#99)', async () => {
    searchCaseLaw
      .mockResolvedValue(zeroHits())
      .mockResolvedValueOnce(zeroHits())
      .mockResolvedValueOnce(page('search-vwgh-vwslg-fallback-1485-1950.json'));
    const result = await lookup({ citation: 'VwSlg 1485 A/1950' });
    expect(result.resolution_note).toContain(
      'list them with ris_search_case_law court: vwgh, collection_number: "*1485*", decided_from: "1950-01-01", decided_to: "1950-12-31".',
    );
    await expectRecipeReproduces(result.resolution_note);
  });

  it('a VwSlg fallback page naming two decisions lists them with the second search (#99)', async () => {
    const base = page('search-vwgh-vwslg-fallback-64-1947.json');
    const first = base.hits[0]!;
    const another = {
      ...first,
      documentNumber: 'JWR_1947000999_19470505X01',
      metadata: {
        ...first.metadata,
        collectionNumber: 'VwSlg 64 F/1947',
        decisionDate: '1947-05-05',
      } as RisHit['metadata'],
    };
    searchCaseLaw
      .mockResolvedValue(zeroHits())
      .mockResolvedValueOnce(zeroHits())
      .mockResolvedValueOnce({ ...base, hits: [...base.hits, another], total: base.total + 1 });
    const result = await lookup({ citation: 'VwSlg 64/1947' });
    expect(result.found).toBe(false);
    await expectRecipeReproduces(result.guidance);
  });

  it('the partless BGBl. collision names the number it matched with', async () => {
    const result = await resolveAgainst(searchGazette, 'search-bgblauth-50-2025.json', {
      citation: 'BGBl. Nr. 50/2025',
    });
    expect(result.guidance).toMatch(/All matches: ris_search_gazette number: "50\/2025"\.$/);
    await expectRecipeReproduces(result.guidance);
  });

  it('a 1945 cite counts only its own series, names the other, and still closes on the recipe (#65)', async () => {
    const base = page('search-bgblpdf-1-1945.json');
    const stgbl = base.hits.find((hit) => hit.documentNumber === '1945_1_0')!;
    searchGazette.mockResolvedValue({ ...base, hits: [...base.hits, stgbl], total: 3 });
    const result = await risLookupCitation.handler(
      risLookupCitation.input.parse({ citation: 'StGBl. Nr. 1/1945' }),
      createMockContext({ errors: risLookupCitation.errors }),
    );
    expect(result.alternatives_count).toBe(1);
    expect(result.resolution_note).toBe(
      'Resolved via ris_search_gazette (BgblPdf) — number "1/1945". Number "1/1945" also names BGBl. Nr. 1/1945, an entry in another gazette series that shares its numbering — not an alternative. 1 more matched — list them with ris_search_gazette number: "1/1945".',
    );
    await expectRecipeReproduces(result.resolution_note);
  });

  it('a cite whose number only another series carries names the search that matched it (#65)', async () => {
    const base = page('search-bgblpdf-1-1945.json');
    const stgblOnly = base.hits.filter((hit) => hit.documentNumber === '1945_1_0');
    searchGazette.mockResolvedValue({ ...base, hits: stgblOnly, total: 1 });
    const result = await risLookupCitation.handler(
      risLookupCitation.input.parse({ citation: 'BGBl. Nr. 1/1945' }),
      createMockContext({ errors: risLookupCitation.errors }),
    );
    await expectRecipeReproduces(result.guidance);
  });
});

/** Resolve one citation with no mock queued beyond `beforeEach`'s reset. */
async function lookup(input: Record<string, unknown>) {
  const ctx = createMockContext({ errors: risLookupCitation.errors });
  return await risLookupCitation.handler(risLookupCitation.input.parse(input), ctx);
}

const EUR_LEX = 'https://eur-lex.europa.eu/legal-content/DE/TXT/?uri=CELEX:';
const CASE_LAW_HINT =
  'ris_search_case_law with a court (vfgh, vwgh, bvwg, dsk, or justiz) and norm:';
const RIS_DOES_NOT_CONSOLIDATE = 'RIS does not consolidate EU law, so nothing was searched.';

/**
 * The EU-miss guidance for `label` (the cite as the miss names it), the act it is (`null`: a
 * CELEX the EU-act set does not hold, named alone), and the case-law norm (`null`: no section).
 */
const euMiss = (label: string, act: string | null, celex: string, norm: string | null) =>
  `${label} is EU law: ${act === null ? '' : `${act}, `}CELEX ${celex}. ${RIS_DOES_NOT_CONSOLIDATE} Read it on EUR-Lex: ${EUR_LEX}${celex}.${norm === null ? '' : ` Austrian decisions citing it: ${CASE_LAW_HINT} '${norm}'.`}`;

/** The EU-miss guidance for an EC Treaty cite (`EG` / `EGV`), which names no CELEX. */
const ecTreatyMiss = (label: string, norm: string | null) =>
  `${label} is EU law: the Treaty establishing the European Community (EC Treaty). ${RIS_DOES_NOT_CONSOLIDATE} Find the act on EUR-Lex: https://eur-lex.europa.eu.${norm === null ? '' : ` Austrian decisions citing it: ${CASE_LAW_HINT} '${norm}'.`}`;

describe('risLookupCitation — an EU-act cite is decided offline as an EU miss (#67)', () => {
  /*
   * Every search mock resolves a real BrKons page, so a cite that still reached RIS would come
   * back found: true (the old route ranked the DSG hit first for "DSGVO") — the miss below can
   * only come from the offline decision.
   */
  beforeEach(() => {
    searchLegislation.mockResolvedValue(page('search-brkons-celex.json'));
    searchCaseLaw.mockResolvedValue(page('search-brkons-celex.json'));
    searchGazette.mockResolvedValue(page('search-brkons-celex.json'));
  });

  const DSGVO = 'Regulation (EU) 2016/679';
  const CHARTER = 'the Charter of Fundamental Rights of the European Union';
  // [citation, the guidance every hint gets]
  const EU_CITES: ReadonlyArray<[string, string]> = [
    ['DSGVO Art32', euMiss('DSGVO Art 32', DSGVO, '32016R0679', 'DSGVO Art32')],
    ['Art 32 DSGVO', euMiss('DSGVO Art 32', DSGVO, '32016R0679', 'DSGVO Art32')],
    ['GRC Art47', euMiss('GRC Art 47', CHARTER, '12016P/TXT', 'GRC Art47')],
    ['EU-GRC Art8', euMiss('EU-GRC Art 8', CHARTER, '12016P/TXT', 'EU-GRC Art8')],
    [
      'EU-Grundrechte-Charta Art47',
      euMiss('EU-Grundrechte-Charta Art 47', CHARTER, '12016P/TXT', 'EU-Grundrechte-Charta Art47'),
    ],
    [
      'EuGVVO 2012 Art25',
      euMiss(
        'EuGVVO 2012 Art 25',
        'Regulation (EU) No 1215/2012',
        '32012R1215',
        'EuGVVO 2012 Art25',
      ),
    ],
    // Courts cite two regulations as EuGVVO, so EUR-Lex is named without a CELEX.
    [
      'EuGVVO Art5',
      `EuGVVO Art 5 is EU law: Regulation (EC) No 44/2001 or Regulation (EU) No 1215/2012, which courts both cite as EuGVVO. ${RIS_DOES_NOT_CONSOLIDATE} Find the act on EUR-Lex: https://eur-lex.europa.eu. Austrian decisions citing it: ${CASE_LAW_HINT} 'EuGVVO Art5'.`,
    ],
    [
      'EuInsVO 2015 Art6',
      euMiss('EuInsVO 2015 Art 6', 'Regulation (EU) 2015/848', '32015R0848', 'EuInsVO 2015 Art6'),
    ],
    ['EuUVO Art5', euMiss('EuUVO Art 5', 'Regulation (EC) No 4/2009', '32009R0004', 'EuUVO Art5')],
    ['DSGVO', euMiss('DSGVO', DSGVO, '32016R0679', null)],
    ['GRC', euMiss('GRC', CHARTER, '12016P/TXT', null)],
    ['DSGVO ErwGr47', euMiss('DSGVO', DSGVO, '32016R0679', null)],
    ['DSGVO Erwägungsgrund141', euMiss('DSGVO', DSGVO, '32016R0679', null)],
    // The #5 rows that cite the DSGVO with a trailing sub-provision.
    ['DSGVO Art6 Abs1 litc', euMiss('DSGVO Art 6', DSGVO, '32016R0679', 'DSGVO Art6')],
    ['DSGVO Art4 Z2', euMiss('DSGVO Art 4', DSGVO, '32016R0679', 'DSGVO Art4')],
    // Matching is case-insensitive with whitespace collapsed.
    ['dsgvo  art 32', euMiss('dsgvo Art 32', DSGVO, '32016R0679', 'dsgvo Art32')],
    /*
     * The EC Treaty, renumbered at Amsterdam, so named without a CELEX. Before, "EG" searched
     * the title "EG": bare, it resolved to the EC–Switzerland free-movement agreement; with Art
     * 10, to the EC anti-fraud agreement with Switzerland; with Art 175, to the EC–Chile
     * association agreement (2026-10-24).
     */
    ['EG Art234', ecTreatyMiss('EG Art 234', 'EG Art234')],
    ['EG Art 10', ecTreatyMiss('EG Art 10', 'EG Art10')],
    ['EG', ecTreatyMiss('EG', null)],
    ['EGV Art177', ecTreatyMiss('EGV Art 177', 'EGV Art177')],
    ['Art 234 EG', ecTreatyMiss('EG Art 234', 'EG Art234')],
    // The first norm of a ". "-joined entry, the rest named (#76).
    [
      'DSGVO Art6. ZPO §1',
      `${euMiss('DSGVO Art 6', DSGVO, '32016R0679', 'DSGVO Art6')} The entry also cites ZPO §1 — look it up as its own citation.`,
    ],
  ];

  it.each(EU_CITES)(
    '"%s" returns the same EU miss with no hint, a state hint, or in_force_as_of, and searches nothing',
    async (citation, guidance) => {
      const results = [
        await lookup({ citation }),
        await lookup({ citation, state: 'wien' }),
        await lookup({ citation, in_force_as_of: '2020-01-01' }),
      ];
      expect(searchLegislation).not.toHaveBeenCalled();
      expect(searchCaseLaw).not.toHaveBeenCalled();
      expect(searchGazette).not.toHaveBeenCalled();
      for (const result of results) {
        expect(result).toStrictEqual({ found: false, kind: 'norm', guidance });
      }
    },
  );

  it('pins the whole guidance and its content[] rendering for "DSGVO Art32"', async () => {
    const result = await lookup({ citation: 'DSGVO Art32' });
    const guidance = `DSGVO Art 32 is EU law: Regulation (EU) 2016/679, CELEX 32016R0679. ${RIS_DOES_NOT_CONSOLIDATE} Read it on EUR-Lex: ${EUR_LEX}32016R0679. Austrian decisions citing it: ${CASE_LAW_HINT} 'DSGVO Art32'.`;
    expect(result).toEqual({ found: false, kind: 'norm', guidance });

    const text = (risLookupCitation.format!(result)[0] as { type: 'text'; text: string }).text;
    expect(text).toBe(`**found**: false\n**kind**: norm\n\n${guidance}`);
  });

  it.each([
    ['Art 6 Abs 1 lit a-c DSGVO', 'The remainder was not resolved: Abs 1 lit a-c.'],
    ['32016R0679 DSGVO Art6 Abs1–3', 'The remainder was not resolved: Abs1–3.'],
    ['Art 6 ff DSGVO', 'The citation means “and following”.'],
  ])('explains the omitted part of %s without claiming a search', async (citation, omitted) => {
    const result = await runToolContract(risLookupCitation, { citation });
    const guidance = `${euMiss('DSGVO Art 6', DSGVO, '32016R0679', 'DSGVO Art6')} ${omitted}`;
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(result.structuredContent).toEqual({ found: false, kind: 'norm', guidance });
    expect(contentText(result)).toBe(`**found**: false\n**kind**: norm\n\n${guidance}`);
  });

  it('an EC Treaty entry naming several articles misses on both surfaces, naming the rest', async () => {
    const result = await runToolContract(risLookupCitation, { citation: 'EG Art28, Art234' });
    const guidance = `${ecTreatyMiss('EG Art 28', 'EG Art28')} The entry also cites EG Art234 — look it up as its own citation.`;
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(result.structuredContent).toEqual({ found: false, kind: 'norm', guidance });
    expect(contentText(result)).toBe(`**found**: false\n**kind**: norm\n\n${guidance}`);
  });

  it('stays a result through the production output parse, under a forced kind: "norm" too', async () => {
    const result = await runToolContract(risLookupCitation, {
      citation: 'DSGVO',
      kind: 'norm',
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ found: false, kind: 'norm' });
    expect(searchLegislation).not.toHaveBeenCalled();
  });

  // [citation, its guidance] — a CELEX the EU-act set does not hold names no act.
  const CELEX_LED: ReadonlyArray<[string, string]> = [
    ['32016R0679 DSGVO Art6 Abs1', euMiss('DSGVO Art 6', DSGVO, '32016R0679', 'DSGVO Art6')],
    ['32016R0679 DSGVO', euMiss('DSGVO', DSGVO, '32016R0679', null)],
    [
      '31995L0046 Datenschutz-RL Art7 litf',
      euMiss('Datenschutz-RL Art 7', null, '31995L0046', 'Datenschutz-RL Art7'),
    ],
    [
      '12010P/TXT Grundrechte Charta Art47',
      euMiss('Grundrechte Charta Art 47', null, '12010P/TXT', 'Grundrechte Charta Art47'),
    ],
    /*
     * A pre-Lisbon treaty CELEX (sector 1, E or M, before 2008) names the EC Treaty or an older
     * TEU, which RIS does not consolidate. VwGH ends these entries in ";" — the drop is what lets
     * the terminated form parse at all.
     */
    ['11997E175 EG Art175;', euMiss('EG Art 175', null, '11997E175', 'EG Art175')],
    ['11997E175 EG Art175', euMiss('EG Art 175', null, '11997E175', 'EG Art175')],
    ['11997E234 EG Art234;', euMiss('EG Art 234', null, '11997E234', 'EG Art234')],
    ['12006E234 EG Art234', euMiss('EG Art 234', null, '12006E234', 'EG Art234')],
    ['11957E177 EWGV Art177', euMiss('EWGV Art 177', null, '11957E177', 'EWGV Art177')],
    ['11992M006 EUV Art6', euMiss('EUV Art 6', null, '11992M006', 'EUV Art6')],
    ['11997M/TXT EUV Art6', euMiss('EUV Art 6', null, '11997M/TXT', 'EUV Art6')],
  ];

  it.each(CELEX_LED)(
    'a leading CELEX "%s" makes an EU miss carrying its own CELEX, with no RIS request',
    async (citation, guidance) => {
      const result = await lookup({ citation });
      expect(searchLegislation).not.toHaveBeenCalled();
      expect(searchCaseLaw).not.toHaveBeenCalled();
      expect(result).toStrictEqual({ found: false, kind: 'norm', guidance });
    },
  );

  it.each([
    ['32016R0679 Art6', 'Art 6'],
    ['32016R0679 Art6 Abs1', 'Art 6'],
    ['32016R0679 § 5 lit a', '§ 5'],
  ])(
    'labels "%s", a CELEX and a bare section, by the CELEX it names',
    async (citation, provision) => {
      const result = await lookup({ citation });
      expect(searchLegislation).not.toHaveBeenCalled();
      expect(result).toEqual({
        found: false,
        kind: 'norm',
        guidance: `${provision} of CELEX 32016R0679 is EU law. ${RIS_DOES_NOT_CONSOLIDATE} Read it on EUR-Lex: ${EUR_LEX}32016R0679.`,
      });
    },
  );

  it.each([
    ['12010E267 AEUV Art267', 'AEUV Art267', 'AEUV', '267'],
    ['12010M004 EUV Art4 Abs3', 'EUV Art4', 'EUV', '4'],
    // The whole-treaty CELEX names the same consolidated treaty.
    ['12012E/TXT AEUV Art267', 'AEUV Art267', 'AEUV', '267'],
    ['12016M/TXT EUV Art6', 'EUV Art6', 'EUV', '6'],
    // 2008 is the first post-Lisbon consolidation (OJ C 115), and VwGH ends these in ";" too.
    ['12008E267 AEUV Art267', 'AEUV Art267', 'AEUV', '267'],
    ['12008M004 EUV Art4', 'EUV Art4', 'EUV', '4'],
    ['12010E267 AEUV Art267;', 'AEUV Art267', 'AEUV', '267'],
  ])(
    'a TFEU/TEU CELEX "%s" is stripped and resolves exactly as "%s"',
    async (led, plain, title, section) => {
      const ledResult = await lookup({ citation: led });
      const plainResult = await lookup({ citation: plain });
      expect(searchLegislation).toHaveBeenCalledTimes(2);
      expect(searchLegislation.mock.calls[0]?.[0]).toEqual({
        application: 'BrKons',
        inForceAsOf: todayInAustria(),
        pageSize: 100,
        title,
        sectionFrom: section,
        sectionTo: section,
        sectionType: 'Artikel',
      });
      expect(searchLegislation.mock.calls[1]?.[0]).toEqual(searchLegislation.mock.calls[0]?.[0]);
      expect(ledResult).toEqual(plainResult);
      expect(ledResult.found).toBe(true);
    },
  );

  it.each([
    ['Art6 Abs 1-3', 'Art 6', 'Abs 1-3'],
    ['Art 6(1)–(3)', 'Art 6', '(1)–(3)'],
    ['§§ 6, 24-25', '§ 6', ', 24-25'],
    ['Art 6 Abs 1 lit a-c', 'Art 6', 'Abs 1 lit a-c'],
  ])(
    'keeps a bare range out of the law name with or without CELEX: %s',
    async (citation, label, omitted) => {
      const bare = await runToolContract(risLookupCitation, { citation });
      const withCelex = await runToolContract(risLookupCitation, {
        citation: `32016R0679 ${citation}`,
      });
      expect(searchLegislation).not.toHaveBeenCalled();
      const missing = `names a provision, ${label}, but no law, so nothing was searched.`;
      expect(bare.structuredContent).toMatchObject({
        found: false,
        guidance: expect.stringContaining(missing),
      });
      expect(contentText(bare)).toContain(missing);
      const guidance = `${label} of CELEX 32016R0679 is EU law. ${RIS_DOES_NOT_CONSOLIDATE} Read it on EUR-Lex: ${EUR_LEX}32016R0679. The remainder was not resolved: ${omitted}.`;
      expect(withCelex.structuredContent).toEqual({ found: false, kind: 'norm', guidance });
      expect(contentText(withCelex)).toBe(`**found**: false\n**kind**: norm\n\n${guidance}`);
    },
  );

  // [citation, the provision it names, the cite the guidance names (default: the citation)]
  const PROVISION_ONLY: ReadonlyArray<[string, string, string?]> = [
    ['Art6 Abs1', 'Art 6'],
    ['Art 6 Abs 1 Z 3', 'Art 6'],
    ['§ 5 Abs 1', '§ 5'],
    ['§ 1 lit b', '§ 1'],
    ['§ 6 Abs 1 Z 3', '§ 6'],
    ['§ 6 Abs. 1', '§ 6'],
    ['§6 Z3', '§ 6'],
    ['§ 6 lit. b', '§ 6'],
    // A parenthesized Absatz, spaced or attached, and a terminal "." or "," (#73).
    ['Art6(1)', 'Art 6'],
    ['Art6(1)abs2abs3 Z4', 'Art 6'],
    ['§ 6 A Abs1litbsatz2', '§ 6A'],
    ['§ 6 (1a)', '§ 6'],
    ['Art 6 Abs 1.', 'Art 6', 'Art 6 Abs 1'],
    ['§ 6 Z 2,', '§ 6', '§ 6 Z 2'],
    ['§ 6 Z. 2', '§ 6'],
    // No sub-provision at all: "Art 6" used to search the title "Art 6".
    ['§ 6', '§ 6'],
    ['Art 6', 'Art 6'],
    ['Artikel 10a', 'Art 10a'],
    // Abs and Satz read in any case.
    ['Art6 abs1', 'Art 6'],
    ['Art 6 ABS 1', 'Art 6'],
    ['§ 5 satz 2', '§ 5'],
    ['§ 5 Abs 1 satz 2', '§ 5'],
  ];

  it.each(PROVISION_ONLY)(
    'never reads a sub-provision as the abbreviation — "%s" names %s but no law, with no search',
    async (citation, provision, read = citation) => {
      const result = await lookup({ citation });
      expect(searchLegislation).not.toHaveBeenCalled();
      expect(result).toEqual({
        found: false,
        kind: 'norm',
        guidance: `'${read}' names a provision, ${provision}, but no law, so nothing was searched. Add the law's abbreviation: '<abbr> ${provision}'. Formats: ris_list_reference topic citation_formats.`,
      });
    },
  );

  it.each([
    ['§ 3 LitG', 'LitG', '3'],
    ['§ 1 ZPO', 'ZPO', '1'],
    ['§ 2 Z-Gesetz', 'Z-Gesetz', '2'],
  ])(
    'keeps Z and lit case-sensitive — "%s" still searches the law %s',
    async (citation, title, section) => {
      await lookup({ citation });
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({ title, sectionFrom: section });
    },
  );

  it.each(['Abs 1', 'DSG §', 'DSG § Abs 1'])(
    '"%s", which names neither a section nor a law it can read, is reported unread — no search, no title retry',
    async (citation) => {
      const result = await lookup({ citation });
      expect(searchLegislation).not.toHaveBeenCalled();
      expect(result).toEqual({ found: false, kind: 'norm', guidance: UNREADABLE_NORM(citation) });
    },
  );

  it('answers a provision without a law offline under a state hint and in_force_as_of too', async () => {
    const result = await runToolContract(risLookupCitation, {
      citation: 'Art6 Abs1',
      state: 'wien',
      in_force_as_of: '2020-01-01',
    });
    const guidance = `'Art6 Abs1' names a provision, Art 6, but no law, so nothing was searched. Add the law's abbreviation: '<abbr> Art 6'. Formats: ris_list_reference topic citation_formats.`;
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(result.structuredContent).toEqual({ found: false, kind: 'norm', guidance });
    expect(readCommonMark(contentText(result))).toBe(
      `⟨strong⟩found⟨/strong⟩: false\n⟨strong⟩kind⟨/strong⟩: norm\n\n${guidance}`,
    );
  });

  it.each([
    ['AEUV Art267', 'AEUV', '267', 'Artikel'],
    ['EUV Art6', 'EUV', '6', 'Artikel'],
    ['EMRK Art8', 'EMRK', '8', 'Artikel'],
    ['DSG §1', 'DSG', '1', 'Paragraph'],
    ['§ 6 DSG', 'DSG', '6', 'Paragraph'],
    ['EU-JZG §1', 'EU-JZG', '1', 'Paragraph'],
    ['§ 22 Abs 1 DSG', 'DSG', '22', 'Paragraph'],
    ['LitG §3', 'LitG', '3', 'Paragraph'],
  ])('"%s" still routes to RIS unchanged', async (citation, title, section, sectionType) => {
    const result = await lookup({ citation });
    expect(searchLegislation.mock.calls[0]?.[0]).toEqual({
      application: 'BrKons',
      inForceAsOf: todayInAustria(),
      pageSize: 100,
      title,
      sectionFrom: section,
      sectionTo: section,
      sectionType,
    });
    expect(result.found).toBe(true);
  });

  it('a bare non-member that only starts with "EU" still routes to RIS', async () => {
    await lookup({ citation: 'EU-JZG' });
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({ title: 'EU-JZG' });
  });

  it('advertises EMRK Art8 rather than DSGVO Art32, and the EUR-Lex miss, on the tool and in citation_formats', () => {
    const norm = RIS_CITATION_FORMATS.find((format) => format.kind === 'norm')!;
    const formats = [norm.description, norm.resolvesVia, ...norm.examples].join(' ');
    for (const surface of [risLookupCitation.description, formats]) {
      expect(surface).toContain('EMRK Art8');
      expect(surface).not.toContain('DSGVO Art32');
      expect(surface).toContain('returns found: false pointing to EUR-Lex');
      expect(surface).toContain('the EC Treaty as EG');
    }
    expect(norm.resolvesVia).toContain('("11997E175 EG Art175") names the EC Treaty');
    expect(norm.examples).toContain('EMRK Art8');
  });
});

/**
 * The EU-miss guidance for an act cited by its number (`label`, the cite as parsed), which names
 * no act and no CELEX, and the case-law norm (`null`: no section).
 */
const numberedEuMiss = (label: string, norm: string | null) =>
  `${label} is EU law. ${RIS_DOES_NOT_CONSOLIDATE} Find the act on EUR-Lex: https://eur-lex.europa.eu.${norm === null ? '' : ` Austrian decisions citing it: ${CASE_LAW_HINT} '${norm}'.`}`;

describe('risLookupCitation — an EU act cited as "EG-Vertrag" or by its act number is an EU miss (#83)', () => {
  // As in #67: a cite that still reached RIS would come back found: true from this page.
  beforeEach(() => {
    searchLegislation.mockResolvedValue(page('search-brkons-celex.json'));
    searchCaseLaw.mockResolvedValue(page('search-brkons-celex.json'));
    searchGazette.mockResolvedValue(page('search-brkons-celex.json'));
  });

  const GWRL = '6. Geldwäscherichtlinie 2024/1640/EU';
  // [citation, the guidance every hint gets]
  const NUMBERED_CITES: ReadonlyArray<[string, string]> = [
    ['EG-Vertrag Art5', ecTreatyMiss('EG-Vertrag Art 5', 'EG-Vertrag Art5')],
    ['Art 5 EG-Vertrag', ecTreatyMiss('EG-Vertrag Art 5', 'EG-Vertrag Art5')],
    ['EG-VERTRAG Art189', ecTreatyMiss('EG-VERTRAG Art 189', 'EG-VERTRAG Art189')],
    ['EG-Vertrag', ecTreatyMiss('EG-Vertrag', null)],
    ['Art. 3 VO (EG) 178/2002', numberedEuMiss('VO (EG) 178/2002 Art 3', 'VO (EG) 178/2002 Art3')],
    [
      'E Kommission 2002/16/EG Art1;',
      numberedEuMiss('E Kommission 2002/16/EG Art 1', 'E Kommission 2002/16/EG Art1'),
    ],
    ['RL 95/46/EG Art2', numberedEuMiss('RL 95/46/EG Art 2', 'RL 95/46/EG Art2')],
    ['VO (EU) 2016/679 Art6', numberedEuMiss('VO (EU) 2016/679 Art 6', 'VO (EU) 2016/679 Art6')],
    [
      'Richtlinie 2006/123/EG Art 3',
      numberedEuMiss('Richtlinie 2006/123/EG Art 3', 'Richtlinie 2006/123/EG Art3'),
    ],
    [
      `${GWRL} Art1, Art3, Art30`,
      `${numberedEuMiss(`${GWRL} Art 1`, `${GWRL} Art1`)} The entry also cites ${GWRL} Art3 and ${GWRL} Art30 — look each up as its own citation.`,
    ],
    [
      'Verordnung (EU) Nr. 1215/2012 Art 25',
      numberedEuMiss('Verordnung (EU) Nr. 1215/2012 Art 25', 'Verordnung (EU) Nr. 1215/2012 Art25'),
    ],
    [
      'Beschluss Rat 2002/584/Euratom Art2',
      numberedEuMiss('Beschluss Rat 2002/584/Euratom Art 2', 'Beschluss Rat 2002/584/Euratom Art2'),
    ],
    // Case-insensitive, whitespace collapsed.
    ['rl  95/46/eg art 2', numberedEuMiss('rl  95/46/eg Art 2', 'rl  95/46/eg Art2')],
    // Bare: under kind auto these read as norms, never as a VfGH or VwGH case number.
    ['RL 2006/123/EG', numberedEuMiss('RL 2006/123/EG', null)],
    ['VO (EG) 178/2002', numberedEuMiss('VO (EG) 178/2002', null)],
    ['2002/16/EG', numberedEuMiss('2002/16/EG', null)],
    ['(EU) 2016/679', numberedEuMiss('(EU) 2016/679', null)],
    ['Richtlinie 2006/123/EG;', numberedEuMiss('Richtlinie 2006/123/EG', null)],
  ];

  it.each(NUMBERED_CITES)(
    '"%s" returns the same EU miss with no hint, a state hint, or in_force_as_of, and searches nothing',
    async (citation, guidance) => {
      const results = [
        await lookup({ citation }),
        await lookup({ citation, state: 'burgenland' }),
        await lookup({ citation, in_force_as_of: '2020-01-01' }),
        await lookup({ citation, kind: 'norm' }),
      ];
      expect(searchLegislation).not.toHaveBeenCalled();
      expect(searchCaseLaw).not.toHaveBeenCalled();
      expect(searchGazette).not.toHaveBeenCalled();
      for (const result of results) {
        expect(result).toStrictEqual({ found: false, kind: 'norm', guidance });
      }
    },
  );

  it('decides an act number ending in a year before the yearless retry could run (#80)', async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    const result = await lookup({ citation: 'Richtlinie (EU) 2019/1158 Art 5' });
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(result).toStrictEqual({
      found: false,
      kind: 'norm',
      guidance: numberedEuMiss('Richtlinie (EU) 2019/1158 Art 5', 'Richtlinie (EU) 2019/1158 Art5'),
    });
  });

  it('renders a bare act number’s miss on both surfaces', async () => {
    const result = await runToolContract(risLookupCitation, { citation: 'RL 2006/123/EG' });
    const guidance = numberedEuMiss('RL 2006/123/EG', null);
    expect(result.structuredContent).toEqual({ found: false, kind: 'norm', guidance });
    expect(readCommonMark(contentText(result))).toBe(
      `⟨strong⟩found⟨/strong⟩: false\n⟨strong⟩kind⟨/strong⟩: norm\n\n${guidance}`,
    );
  });

  it('takes a bare act number as given under a forced kind: case_number', async () => {
    searchCaseLaw.mockResolvedValue(zeroHits());
    const result = await lookup({ citation: 'RL 2006/123/EG', kind: 'case_number' });
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(searchCaseLaw).toHaveBeenCalledTimes(1);
    expect(searchCaseLaw.mock.calls[0]?.[0]).toEqual({
      caseNumber: 'RL 2006/123/EG',
      court: 'vfgh',
      pageSize: 100,
    });
    expect(result).toStrictEqual({
      found: false,
      kind: 'case_number',
      guidance:
        "No decision for 'RL 2006/123/EG' in Vfgh. Pass court explicitly if known — Geschäftszahl format examples per court: ris_list_reference topic courts. Note Justiz carries selected decisions only. Keyword fallback: ris_search_case_law with query.",
    });
  });

  it('takes a bare act number as given under a forced kind: gazette', async () => {
    const result = await lookup({ citation: 'RL 2006/123/EG', kind: 'gazette' });
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(searchGazette).not.toHaveBeenCalled();
    expect(result).toStrictEqual({
      found: false,
      kind: 'gazette',
      guidance:
        "Could not read a gazette number from 'RL 2006/123/EG'. A gazette citation needs a number and a year — 'BGBl. I Nr. 165/1999', 'BGBl. I 1999 Nr. 165', 'BGBl. Nr. 194/1961', 'RGBl. Nr. 189/1902', or 'LGBl. Nr. 61/2026' with a state hint. Formats: ris_list_reference topic citation_formats. To search without a number, browse with ris_search_gazette published_from/published_to.",
    });
  });

  /*
   * Austrian law whose name holds an EU act number, with the number at the end (after a
   * compound "-RL", or after other words) or at the start: each keeps the search it sent before.
   * [citation, state, title, section, section type]
   */
  it.each([
    ['UmsetzungsG-RL 2014/54/EU §1', undefined, 'UmsetzungsG-RL 2014/54/EU', '1', 'Paragraph'],
    [
      'Entscheidung der Europäischen Kommission zur Festlegung der Bedingungen für RL 94/62/EG Art 1',
      undefined,
      'Entscheidung der Europäischen Kommission zur Festlegung der Bedingungen für RL 94/62/EG',
      '1',
      'Artikel',
    ],
    [
      'Sammelgesetz - Anpassung Richtlinie (EU) 2024/1233 Art 1',
      'burgenland',
      'Sammelgesetz - Anpassung Richtlinie (EU) 2024/1233',
      '1',
      'Artikel',
    ],
    [
      'Richtlinie 2016/801/EU, erforderliche Anpassung Art 1',
      'burgenland',
      'Richtlinie 2016/801/EU, erforderliche Anpassung',
      '1',
      'Artikel',
    ],
    ['Bgld. EU-BA-G §1', 'burgenland', 'Bgld. EU-BA-G', '1', 'Paragraph'],
    ['EU-AHG §1', undefined, 'EU-AHG', '1', 'Paragraph'],
    ['EU-JZG §1', undefined, 'EU-JZG', '1', 'Paragraph'],
    ['Ärztinnen-/Ärzte-EU-VO 2014 §1', undefined, 'Ärztinnen-/Ärzte-EU-VO 2014', '1', 'Paragraph'],
    ['AEUV Art267', undefined, 'AEUV', '267', 'Artikel'],
    ['EUV Art6', undefined, 'EUV', '6', 'Artikel'],
    ['EMRK Art8', undefined, 'EMRK', '8', 'Artikel'],
  ] as const)(
    '"%s" still searches RIS with the same params',
    async (citation, state, title, section, sectionType) => {
      const result = await lookup({ citation, ...(state !== undefined && { state }) });
      expect(searchLegislation).toHaveBeenCalledTimes(1);
      expect(searchLegislation.mock.calls[0]?.[0]).toEqual({
        application: state === undefined ? 'BrKons' : 'LrKons',
        inForceAsOf: todayInAustria(),
        pageSize: 100,
        title,
        sectionFrom: section,
        sectionTo: section,
        sectionType,
        ...(state !== undefined && { state }),
      });
      expect(result.found).toBe(true);
    },
  );

  it('advertises the EC Treaty as EG-Vertrag and the act-number form on the tool and in citation_formats', () => {
    const norm = RIS_CITATION_FORMATS.find((format) => format.kind === 'norm')!;
    for (const surface of [risLookupCitation.description, norm.resolvesVia]) {
      expect(surface).toContain('the EC Treaty as EG, EGV, or EG-Vertrag');
      expect(surface).toContain(
        'an EU act cited by its number ("RL 2006/123/EG", "VO (EG) 178/2002")',
      );
    }
  });
});

describe('risLookupCitation — a comma-joined norms_cited entry resolves its first provision (#72)', () => {
  const NOTE_HEAD = (today: string, title: string, section: string) =>
    `Resolved via ris_search_legislation (BrKons) — title "${title}", § ${section}, in force ${today}.`;

  it('"DSG §1, §24" searches and resolves exactly what "DSG §1" does, naming DSG §24', async () => {
    searchLegislation.mockResolvedValue(page('search-brkons-celex.json'));
    const joined = await lookup({ citation: 'DSG §1, §24' });
    const single = await lookup({ citation: 'DSG §1' });
    const today = todayInAustria();

    expect(searchLegislation).toHaveBeenCalledTimes(2);
    expect(searchLegislation.mock.calls[0]?.[0]).toEqual(searchLegislation.mock.calls[1]?.[0]);
    expect(joined.record).toEqual(single.record);
    expect(joined.alternatives_count).toBe(single.alternatives_count);
    expect(joined.resolution_note).toBe(
      `${NOTE_HEAD(today, 'DSG', '1')} The entry also cites DSG §24 — look it up as its own citation. 76 more matched — list them with ris_search_legislation title: "DSG", section_from: "1", section_to: "1", section_type: Paragraph, in_force_as_of: "${today}".`,
    );
    const text = (risLookupCitation.format!(joined)[0] as { type: 'text'; text: string }).text;
    expect(text).toContain(`**resolution_note**: ${joined.resolution_note}`);
  });

  it('names every remaining provision, as written, under a multi-token abbreviation', async () => {
    searchLegislation.mockResolvedValue(page('search-brkons-celex.json'));
    const result = await lookup({ citation: 'Gemeinsamer Meldestandard-G §5, §112, §113' });
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      title: 'Gemeinsamer Meldestandard-G',
      sectionFrom: '5',
      sectionTo: '5',
      sectionType: 'Paragraph',
    });
    expect(result.resolution_note).toContain(
      ' The entry also cites Gemeinsamer Meldestandard-G §112 and Gemeinsamer Meldestandard-G §113 — look each up as its own citation. ',
    );
  });

  it.each([
    ['DSG §1 Abs1, §24 Abs2 Z3', 'DSG', '1', 'Paragraph', 'DSG §24 Abs2 Z3'],
    ['B-VG Art7, Art139 Abs1', 'B-VG', '7', 'Artikel', 'B-VG Art139 Abs1'],
    ['DSG §1,§24', 'DSG', '1', 'Paragraph', 'DSG §24'],
    // The #73 shapes inside a comma-joined entry.
    ['DSG §1(1), §24(2)', 'DSG', '1', 'Paragraph', 'DSG §24(2)'],
    ['B-VG Art7 Z 2, Art139;', 'B-VG', '7', 'Artikel', 'B-VG Art139'],
    ['1. COVID-19-JuBG §1, §2', '1. COVID-19-JuBG', '1', 'Paragraph', '1. COVID-19-JuBG §2'],
  ])(
    '"%s" keeps each provision’s sub-provisions',
    async (citation, title, section, sectionType, named) => {
      searchLegislation.mockResolvedValue(page('search-brkons-celex.json'));
      const result = await lookup({ citation });
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
        title,
        sectionFrom: section,
        sectionType,
      });
      expect(result.resolution_note).toContain(
        ` The entry also cites ${named} — look it up as its own citation.`,
      );
    },
  );

  it('a first provision that misses returns its own miss, and the guidance names the rest', async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    const result = await lookup({ citation: 'DSG §1, §24, §27' });
    const today = todayInAustria();
    expect(result).toEqual({
      found: false,
      kind: 'norm',
      guidance: `No document for DSG § 1 in force on ${today}. If the provision existed at another time, retry ris_search_legislation with title: 'DSG', section_from/to: '1', section_type: 'Paragraph', include_all_versions: true. If the abbreviation is uncertain, search ris_search_legislation title: 'DSG*'. State law resolves only with an explicit state hint. The entry also cites DSG §24 and DSG §27 — look each up as its own citation.`,
    });
  });

  it('a first provision naming an EU act returns the EU miss, the rest named, with no RIS request', async () => {
    searchLegislation.mockResolvedValue(page('search-brkons-celex.json'));
    const result = await lookup({ citation: 'EU-Grundrechte-Charta Art7, Art8, Art52' });
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(result).toEqual({
      found: false,
      kind: 'norm',
      guidance: `EU-Grundrechte-Charta Art 7 is EU law: the Charter of Fundamental Rights of the European Union, CELEX 12016P/TXT. ${RIS_DOES_NOT_CONSOLIDATE} Read it on EUR-Lex: ${EUR_LEX}12016P/TXT. Austrian decisions citing it: ${CASE_LAW_HINT} 'EU-Grundrechte-Charta Art7'. The entry also cites EU-Grundrechte-Charta Art8 and EU-Grundrechte-Charta Art52 — look each up as its own citation.`,
    });
  });

  it.each([
    // A comma inside a title, not followed by a provision token, stays part of the abbreviation.
    ['Bundesgesetz über A, B und C §5', 'Bundesgesetz über A, B und C', '5'],
    ['Foo, Artenschutz §2', 'Foo, Artenschutz', '2'],
  ])(
    '"%s" reads its title comma as part of the abbreviation, as before',
    async (citation, title, section) => {
      searchLegislation.mockResolvedValue(zeroHits());
      await lookup({ citation });
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({ title, sectionFrom: section });
    },
  );

  it('a comma followed by a word, not a provision, still parses as nothing', async () => {
    const result = await lookup({ citation: 'DSG §1, Artenschutz' });
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(result).toEqual({
      found: false,
      kind: 'norm',
      guidance: UNREADABLE_NORM('DSG §1, Artenschutz'),
    });
  });

  it('round-trips the comma-joined entries a real VfGH page emits — norms_cited itself unchanged', async () => {
    const vfgh = page('search-ecli-vfgh-g13-2025.json');
    const record = toCaseLawRecord(vfgh.hits[0]!, 'Vfgh') as { norms_cited: string[] };
    expect(record.norms_cited).toContain('DSG §1, §24, §27');
    expect(record.norms_cited).toContain(
      'GesundheitstelematikG 2012 §2, §24b, §24c, §24d, §24e, §24f, §24g, §24h, §28b',
    );

    searchLegislation.mockResolvedValue(page('search-brkons-celex.json'));
    const result = await lookup({ citation: 'DSG §1, §24, §27' });
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({ title: 'DSG', sectionFrom: '1' });
    expect(result.resolution_note).toContain(' The entry also cites DSG §24 and DSG §27 — ');
  });
});

/**
 * The sentence a resolved norm's note carries after its head when the cite's first norm names the
 * version it is read in ("idF …", "aF", "nF"), which the lookup never applies (#82, #86).
 */
const VERSION_NOT_APPLIED = (date: string) =>
  ` The version the cite names was not applied: this is the text in force ${date}. To read that version, pass in_force_as_of a date it was in force.`;

describe('risLookupCitation — a norms_cited entry joining full norms with ". " resolves its first norm (#76)', () => {
  /** The sentence naming the rest, as the note and the guidance append it. */
  const ALSO = (cites: readonly string[]) =>
    ` The entry also cites ${cites.length > 1 ? `${cites.slice(0, -1).join(', ')} and ${cites.at(-1)}` : cites[0]} — look ${cites.length === 1 ? 'it' : 'each'} up as its own citation.`;

  /*
   * [entry, the plain cite its first norm is, the rest as named]. OGH (Justiz) headnotes join
   * full norms with ". ", each naming its own law; the first three entries are verbatim. Each
   * entry has to send the plain cite's search and come back with its whole result, the note
   * naming the rest after the plain note's head — and each named cite, looked up on its own as
   * the note says, has to read as a norm and be searched. A first norm naming its version
   * ('versioned') carries VERSION_NOT_APPLIED before the rest.
   */
  const CHAINS: ReadonlyArray<[string, string, readonly string[], 'versioned'?]> = [
    ['ZPO §179. ZPO §275 Abs2', 'ZPO §179', ['ZPO §275 Abs2']],
    ['EO §379 Abs2 Z5. EO §382 Abs1 Z6. EO §384', 'EO §379', ['EO §382 Abs1 Z6', 'EO §384']],
    [
      'ZPO §271. ZPO §182a. IPRG §3. IPRG §4Abs.1',
      'ZPO §271',
      ['ZPO §182a', 'IPRG §3', 'IPRG §4Abs.1'],
    ],
    // An attached parenthesis on either side, an Artikel, more than one space, a final ";".
    ['ZPO §179(1). ZPO §275 Abs2', 'ZPO §179', ['ZPO §275 Abs2']],
    ['ZPO §179. ZPO §275(1)', 'ZPO §179', ['ZPO §275(1)']],
    ['B-VG Art7.  EMRK Art8', 'B-VG Art7', ['EMRK Art8']],
    ['ZPO §179. ZPO §275 Abs2;', 'ZPO §179', ['ZPO §275 Abs2']],
    // Comma-joined provisions on either side of a ". ", each named as its own cite (#72).
    ['ZPO §179, §180. IPRG §3', 'ZPO §179', ['ZPO §180', 'IPRG §3']],
    ['ZPO §179. IPRG §3, §4 Abs1', 'ZPO §179', ['IPRG §3', 'IPRG §4 Abs1']],
    ['DSG §1, §24. ZPO §1, §2. IPRG §3', 'DSG §1', ['DSG §24', 'ZPO §1', 'ZPO §2', 'IPRG §3']],
    // A "." after a sub-provision keyword, an ordinal, or an abbreviating word is no separator.
    ['ZPO §179 Abs. 1. ZPO §275', 'ZPO §179', ['ZPO §275']],
    ['DSG §4 lit. a. ZPO §1', 'DSG §4', ['ZPO §1']],
    ['B-VG Art. 7. EMRK Art. 8', 'B-VG Art7', ['EMRK Art. 8']],
    ['ZPO §1. 1. COVID-19-JuBG §2', 'ZPO §1', ['1. COVID-19-JuBG §2']],
    [
      'ZPO §1. Bgld. Kinder- und JugendhilfeG 2013 §5',
      'ZPO §1',
      ['Bgld. Kinder- und JugendhilfeG 2013 §5'],
    ],
    // A "." after a sub-provision's value splits, and a law whose name starts with "Satz" leads.
    ['ZPO §1 Satz 2. ZPO §2', 'ZPO §1', ['ZPO §2']],
    ['StGB §28 Z. 1. StGB §29', 'StGB §28', ['StGB §29']],
    [
      'ZPO §1. Satzung der Sbg Gebietskrankenkasse §30',
      'ZPO §1',
      ['Satzung der Sbg Gebietskrankenkasse §30'],
    ],
    // A Satz ends a norm; its ordinal ("2. Satz") or a "." before it ("Abs2. Satz 2") does not.
    ['EO §85 Abs2 2. Satz. EO §86', 'EO §85', ['EO §86']],
    ['ZPO §1 Abs1 2. Satz. ZPO §2', 'ZPO §1', ['ZPO §2']],
    ['EO §85 Abs2. 2. Satz. EO §86', 'EO §85', ['EO §86']],
    ['ZPO §1 Abs2. Satz 2. ZPO §3', 'ZPO §1', ['ZPO §3']],
    [
      'VfGG §57 Abs1 erster Satz. VfGG §62 Abs1 zweiter Satz',
      'VfGG §57',
      ['VfGG §62 Abs1 zweiter Satz'],
    ],
    // A norm ending in the amending act an "idF" names, by gazette number or by name, ends there.
    ['AVG §39a idF 1982/199. AVG §40', 'AVG §39a', ['AVG §40'], 'versioned'],
    ['MRG §23 idF WRN 2000. MRG §24', 'MRG §23', ['MRG §24'], 'versioned'],
    // An ordinal after "idF" leads the amending act's name, inside one norm, on either side.
    ['MRG §16 Abs1 idF 3. WÄG Art 2. ZPO §1', 'MRG §16', ['ZPO §1'], 'versioned'],
    // The clause belongs to the later norm, named as written: the first norm names no version.
    ['ZPO §1. MRG §16 Abs1 idF 3. WÄG Art 2', 'ZPO §1', ['MRG §16 Abs1 idF 3. WÄG Art 2']],
  ];

  it.each(CHAINS)(
    '"%s" sends the search "%s" sends and names the rest',
    async (entry, plain, rest, versioned) => {
      searchLegislation.mockResolvedValue(page('search-brkons-celex.json'));
      const chained = await lookup({ citation: entry });
      const single = await lookup({ citation: plain });
      const today = todayInAustria();
      const head = `, in force ${today}.`;
      const version = versioned === undefined ? '' : VERSION_NOT_APPLIED(today);

      expect(searchLegislation).toHaveBeenCalledTimes(2);
      expect(searchLegislation.mock.calls[0]?.[0]).toEqual(searchLegislation.mock.calls[1]?.[0]);
      expect(chained.record).toEqual(single.record);
      expect(chained.alternatives_count).toBe(single.alternatives_count);
      expect(single.resolution_note).toContain(head);
      expect(chained.resolution_note).toBe(
        single.resolution_note!.replace(head, `${head}${version}${ALSO(rest)}`),
      );

      for (const [i, part] of rest.entries()) {
        const own = await lookup({ citation: part });
        expect(own, part).toMatchObject({ found: true, kind: 'norm' });
        expect(own.resolution_note, part).not.toContain('also cites');
        expect(searchLegislation, part).toHaveBeenCalledTimes(3 + i);
      }
    },
  );

  it('a resolution reaches both surfaces, the note naming the rest', async () => {
    searchLegislation.mockResolvedValue(page('search-brkons-celex.json'));
    const result = await runToolContract(risLookupCitation, {
      citation: 'ZPO §179. ZPO §275 Abs2',
      in_force_as_of: '2026-10-24',
    });
    const structured = result.structuredContent as { found: boolean; resolution_note: string };
    expect(result.isError).toBeFalsy();
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      title: 'ZPO',
      sectionFrom: '179',
      sectionTo: '179',
      sectionType: 'Paragraph',
    });
    expect(structured.found).toBe(true);
    expect(structured.resolution_note).toMatch(
      /^Resolved via ris_search_legislation \(BrKons\) — title "ZPO", § 179, in force 2026-10-24\. The entry also cites ZPO §275 Abs2 — look it up as its own citation\. /,
    );
    expect(contentText(result)).toContain(`**resolution_note**: ${structured.resolution_note}`);
  });

  it('a first norm that misses returns its own miss on both surfaces, the guidance naming the rest', async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    const result = await runToolContract(risLookupCitation, {
      citation: 'ZPO §271. ZPO §182a. IPRG §3',
      in_force_as_of: '2026-10-24',
    });
    const guidance = `No document for ZPO § 271 in force on 2026-10-24. If the provision existed at another time, retry ris_search_legislation with title: 'ZPO', section_from/to: '271', section_type: 'Paragraph', include_all_versions: true. If the abbreviation is uncertain, search ris_search_legislation title: 'ZPO*'. State law resolves only with an explicit state hint.${ALSO(['ZPO §182a', 'IPRG §3'])}`;
    expect(searchLegislation).toHaveBeenCalledTimes(1);
    expect(result.structuredContent).toEqual({ found: false, kind: 'norm', guidance });
    expect(readCommonMark(contentText(result))).toBe(
      `⟨strong⟩found⟨/strong⟩: false\n⟨strong⟩kind⟨/strong⟩: norm\n\n${guidance}`,
    );
  });

  it.each([
    // Real entries whose ". " belongs to one law's name, or leads no other norm: read as before.
    ['EMRK 7. ZP Art4', 'EMRK 7. ZP', '4', 'Artikel'],
    // The "idF" clause before the section is the version read, not part of the law (#82).
    ['MRG idF 3. WÄG §16 Abs8', 'MRG', '16', 'Paragraph'],
    ['EO §85 Abs2 2. Satz', 'EO', '85', 'Paragraph'],
    [
      'Bgld. Kinder- und JugendhilfeG 2013 §5',
      'Bgld. Kinder- und JugendhilfeG 2013',
      '5',
      'Paragraph',
    ],
    ['XYZ u. a. G §5', 'XYZ u. a. G', '5', 'Paragraph'],
    // An ordinal after "idF" names the amending act, even with a provision on both sides of it.
    ['MRG §16 Abs1 idF 3. WÄG Art 2', 'MRG', '16', 'Paragraph'],
    ['MRG §16 Abs1 idF des 3. WÄG Art 2', 'MRG', '16', 'Paragraph'],
  ] as const)(
    '"%s" stays one norm and names nothing else',
    async (citation, title, section, sectionType) => {
      searchLegislation.mockResolvedValue(page('search-brkons-celex.json'));
      const result = await lookup({ citation });
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
        title,
        sectionFrom: section,
        sectionType,
      });
      expect(result.found).toBe(true);
      expect(result.resolution_note).not.toContain('also cites');
    },
  );

  it('advertises the ". "-joined form on the tool and in citation_formats', () => {
    const norm = RIS_CITATION_FORMATS.find((format) => format.kind === 'norm')!;
    for (const surface of [risLookupCitation.description, norm.description]) {
      expect(surface).toContain('"ZPO §179. ZPO §275 Abs2"');
    }
  });
});

/**
 * [entry, the plain cite it reads as, the rest as named]. The entry has to send the plain cite's
 * search and come back with its whole result, the note naming the rest after the plain note's
 * head. Shared by the long-title short form (#81) and the version-clause (#82) suites; a
 * `versioned` entry, one naming the version its law is read in, also carries VERSION_NOT_APPLIED
 * after the head, before the rest.
 */
async function expectReadsAsPlain(
  entry: string,
  plain: string,
  rest: readonly string[],
  kind: 'auto' | 'norm' = 'auto',
  versioned = false,
): Promise<void> {
  searchLegislation.mockResolvedValue(page('search-brkons-celex.json'));
  const read = await lookup({ citation: entry, kind });
  const single = await lookup({ citation: plain });
  const head = `, in force ${todayInAustria()}.`;
  const version = versioned ? VERSION_NOT_APPLIED(todayInAustria()) : '';
  const also =
    rest.length === 0
      ? ''
      : ` The entry also cites ${rest.length > 1 ? `${rest.slice(0, -1).join(', ')} and ${rest.at(-1)}` : rest[0]} — look ${rest.length === 1 ? 'it' : 'each'} up as its own citation.`;

  expect(searchGazette).not.toHaveBeenCalled();
  expect(searchLegislation).toHaveBeenCalledTimes(2);
  expect(searchLegislation.mock.calls[0]?.[0]).toEqual(searchLegislation.mock.calls[1]?.[0]);
  expect(read.record).toEqual(single.record);
  expect(read).toMatchObject({ found: true, kind: 'norm' });
  expect(single.resolution_note).toContain(head);
  expect(single.resolution_note).not.toContain(VERSION_NOT_APPLIED(todayInAustria()));
  expect(read.resolution_note).toBe(
    single.resolution_note!.replace(head, `${head}${version}${also}`),
  );
}

describe('risLookupCitation — a long title’s " - <short form> §N" is read as the short form (#81)', () => {
  const VO_HMV =
    'Verfahrensordnung zur Herausgabe des Heilmittelverzeichnisses nach §351g ASVG - VO-HMV §29, §32, §34';

  it.each<[string, string, readonly string[]]>([
    ['StaatsanwaltschaftsG - StAG §35 Abs1', 'StAG §35 Abs1', []],
    [VO_HMV, 'VO-HMV §29', ['VO-HMV §32', 'VO-HMV §34']],
    [
      'Verfahrensordnung für parlamentarische Untersuchungsausschüsse - VO-UA §3, §22',
      'VO-UA §3',
      ['VO-UA §22'],
    ],
    ['Übk über die zivilrechtlichen Aspekte int Kindesentführung - HKÜ Art12', 'HKÜ Art12', []],
    // A four-digit year after the short form, as RIS titles carry one ("Jagdgesetz 2004 - TJG 2004").
    ['Tiroler Jagdgesetz 2004 - TJG 2004 §5', 'TJG 2004 §5', []],
    ['Jagdgesetz 2004 - TJG 2004 §5', 'TJG 2004 §5', []],
    ['Jagdgesetz 2004 - tjg 2004 §5', 'tjg 2004 §5', []],
    ['Konvention zum Schutze der Menschenrechte und Grundfreiheiten - EMRK Art8', 'EMRK Art8', []],
    ['Strafgesetz - StGB §1', 'StGB §1', []],
    ['Verfahrensgesetz - BFA-VG §1', 'BFA-VG §1', []],
    // An en dash, as one entry writes the same title.
    ['Verfahrensordnung für parlamentarische Untersuchungsausschüsse – VO-UA §27', 'VO-UA §27', []],
    // The first norm of a ". "-joined entry; a later one is named as written.
    ['StaatsanwaltschaftsG - StAG §35. ZPO §1', 'StAG §35', ['ZPO §1']],
  ])('"%s" sends the search "%s" sends and names the rest', async (entry, plain, rest) => {
    await expectReadsAsPlain(entry, plain, rest);
  });

  it('a short form that misses names it in the guidance and the retry, the rest under it, on both surfaces', async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    const result = await runToolContract(risLookupCitation, {
      citation: VO_HMV,
      in_force_as_of: '2026-10-24',
    });
    const guidance =
      "No document for VO-HMV § 29 in force on 2026-10-24. If the provision existed at another time, retry ris_search_legislation with title: 'VO-HMV', section_from/to: '29', section_type: 'Paragraph', include_all_versions: true. If the abbreviation is uncertain, search ris_search_legislation title: 'VO-HMV*'. State law resolves only with an explicit state hint. The entry also cites VO-HMV §32 and VO-HMV §34 — look each up as its own citation.";
    expect(searchLegislation).toHaveBeenCalledTimes(1);
    expect(searchLegislation.mock.calls[0]?.[0]).toEqual({
      application: 'BrKons',
      inForceAsOf: '2026-10-24',
      pageSize: 100,
      title: 'VO-HMV',
      sectionFrom: '29',
      sectionTo: '29',
      sectionType: 'Paragraph',
    });
    expect(result.structuredContent).toEqual({ found: false, kind: 'norm', guidance });
    expect(readCommonMark(contentText(result))).toBe(
      `⟨strong⟩found⟨/strong⟩: false\n⟨strong⟩kind⟨/strong⟩: norm\n\n${guidance}`,
    );
  });

  it('a resolved short form’s "list them" recipe carries the short form', async () => {
    searchLegislation.mockResolvedValue(
      pageRefiled('search-brkons-celex.json', { abbreviation: 'StAG' }),
    );
    const result = await lookup({
      citation: 'StaatsanwaltschaftsG - StAG §35 Abs1',
      in_force_as_of: '2026-10-24',
    });
    expect(result.resolution_note).toBe(
      'Resolved via ris_search_legislation (BrKons) — title "StAG", § 35, in force 2026-10-24. 76 more matched — list them with ris_search_legislation title: "StAG", section_from: "35", section_to: "35", section_type: Paragraph, in_force_as_of: "2026-10-24".',
    );
  });

  /*
   * [citation, title, section, sectionType] — today's reading, kept. A " - " not followed by one
   * word and a §/Artikel number, a dash after a text that already ends in a provision (two whole
   * cites joined by a dash), a section-first cite, and a long title with no short form.
   */
  it.each<[string, string, string, 'Artikel' | 'Paragraph', number?]>([
    [
      'Vollstreckungsvertrag Österreich - Jugoslawien betr Schiedssprüche und Schiedsvergleiche Art2 lite',
      'Vollstreckungsvertrag Österreich - Jugoslawien betr Schiedssprüche und Schiedsvergleiche',
      '2',
      'Artikel',
    ],
    ['B-VG Art7 Abs1 / Gesetz - Verwaltungsakt', 'B-VG', '7', 'Artikel'],
    [
      'EG-RL 97/81/EG - Rahmenvereinbarung über Teilzeitarbeit 31997L0081 §4',
      'EG-RL 97/81/EG - Rahmenvereinbarung über Teilzeitarbeit 31997L0081',
      '4',
      'Paragraph',
    ],
    [
      'Verfahrensordnung für parlamentarische Untersuchungsausschüsse - VO- UA §3 Abs3',
      'Verfahrensordnung für parlamentarische Untersuchungsausschüsse - VO- UA',
      '3',
      'Paragraph',
    ],
    [
      'Verfahrensordnung zur Herausgabe des Erstattungskodex nach §351g ASVG - VO-EKO XII. Abschnitt',
      'Verfahrensordnung zur Herausgabe des Erstattungskodex nach',
      '351g',
      'Paragraph',
    ],
    [
      'Verfahrensordnung zur Herausgabe des Erstattungskodex nach §351g ASVG §23, §24',
      'Verfahrensordnung zur Herausgabe des Erstattungskodex nach',
      '351g',
      'Paragraph',
    ],
    ['ASVG §5 - ABGB §1', 'ASVG', '5', 'Paragraph'],
    ['ASVG §5 Abs1 - ABGB §1', 'ASVG', '5', 'Paragraph'],
    ['ASVG §5aAbs1litb Z3 - ABGB §1', 'ASVG', '5a', 'Paragraph'],
    ['B-VG Art7 - ABGB §1', 'B-VG Art7 - ABGB', '1', 'Paragraph'],
    ['§ 5 ASVG - ABGB §1', 'ASVG - ABGB §1', '5', 'Paragraph'],
    ['Art 5 B-VG - ABGB §1', 'Art 5 B-VG - ABGB', '1', 'Paragraph'],
    // Its long title is one the courts shorten, so the miss is searched once more (#141).
    ['§ 35 StaatsanwaltschaftsG - StAG', 'StaatsanwaltschaftsG - StAG', '35', 'Paragraph', 2],
    ['Long Title - X 12 §5', 'Long Title - X 12', '5', 'Paragraph'],
    ['Long Title - 2010/28 §5', 'Long Title - 2010/28', '5', 'Paragraph'],
  ])('"%s" keeps today’s reading', async (citation, title, section, sectionType, searches = 1) => {
    searchLegislation.mockResolvedValue(zeroHits());
    const result = await lookup({ citation });
    expect(searchLegislation).toHaveBeenCalledTimes(searches);
    expect(searchLegislation.mock.calls[0]?.[0]).toEqual({
      application: 'BrKons',
      inForceAsOf: todayInAustria(),
      pageSize: 100,
      title,
      sectionFrom: section,
      sectionTo: section,
      sectionType,
    });
    expect(result).toMatchObject({ found: false, kind: 'norm' });
  });

  it('a dash between two whole cites names neither as the other’s short form', async () => {
    await expectReadsAsPlain('ASVG §5 - ABGB §1', 'ASVG §5', []);
  });

  it('a short form with no §/Artikel number stays unclassified, as before', async () => {
    const result = await lookup({ citation: 'StaatsanwaltschaftsG - StAG' });
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(searchCaseLaw).not.toHaveBeenCalled();
    expect(searchGazette).not.toHaveBeenCalled();
    expect(result).toStrictEqual({
      found: false,
      kind: 'unknown',
      guidance: UNCLASSIFIED('StaatsanwaltschaftsG - StAG'),
    });
  });

  it('advertises the short form on the tool and in citation_formats', () => {
    const norm = RIS_CITATION_FORMATS.find((format) => format.kind === 'norm')!;
    for (const surface of [risLookupCitation.description, norm.description]) {
      expect(surface).toContain('"StaatsanwaltschaftsG - StAG §35"');
    }
  });
});

describe('risLookupCitation — an "idF" clause, "aF", or "nF" is the version read, not part of the law (#82, #86)', () => {
  /*
   * [entry, the plain cite it reads as, the rest as named]. Under kind auto and kind norm, a
   * version note between the law and its §/Artikel number is dropped, and a gazette number inside
   * an "idF" clause, before or after the section, no longer routes the cite to the amending act.
   */
  const VERSIONED: ReadonlyArray<[string, string, readonly string[]]> = [
    ['ABGB idF 2. ErwSchG §254 Abs1', 'ABGB §254 Abs1', []],
    ['WEG idF 3.WÄG §17 Abs2', 'WEG §17 Abs2', []],
    ['JN idF ZVN 1983 §45', 'JN §45', []],
    ['EO idF EO-Nov 2000 §211 Abs5', 'EO §211 Abs5', []],
    ['MRG idF 3. WÄG §16', 'MRG §16', []],
    ['ABGB idF vor dem ErbRÄG 2015 §1487', 'ABGB §1487', []],
    ['ABGB idF des 2. ErwSchG §254', 'ABGB §254', []],
    ['ABGB idF ArtI Z38 KindRÄG 2001 §189 Abs2', 'ABGB §189 Abs2', []],
    ['ABGB aF §140', 'ABGB §140', []],
    ['ZPO nF §502 Abs1', 'ZPO §502 Abs1', []],
    // A gazette number inside the clause, before the section or after it.
    ['ABGB idF BGBl I 2010/28 §988', 'ABGB §988', []],
    ['ABGB idF BGBl. I Nr. 15/2013 §167', 'ABGB §167', []],
    ['ABGB idF DaKRÄG (BGBl I Nr 28/2010) §988', 'ABGB §988', []],
    ['ABGB §167 Abs3 idF BGBl I 2013/15', 'ABGB §167 Abs3', []],
    [
      'Oö LustbarkeitsabgabeG 1979 §14 Abs1 idF LGBl 40/1983',
      'Oö LustbarkeitsabgabeG 1979 §14',
      [],
    ],
    ['B-VG idF BGBl I 2/2008 Art7', 'B-VG Art7', []],
    // Section-first, the clause after the law.
    ['§ 167 ABGB idF BGBl I 2013/15', '§ 167 ABGB', []],
    ['§ 254 ABGB idF 2. ErwSchG', '§ 254 ABGB', []],
    ['Art 7 B-VG idF BGBl I 2/2008', 'Art 7 B-VG', []],
    // The other provisions of a comma-joined entry are named under the plain law.
    ['ABGB idF 2. ErwSchG §254, §255', 'ABGB §254', ['ABGB §255']],
  ];

  it.each(VERSIONED)('"%s" sends the search "%s" sends', async (entry, plain, rest) => {
    await expectReadsAsPlain(entry, plain, rest, 'auto', true);
  });

  it.each(VERSIONED)(
    '"%s" under kind norm sends the search "%s" sends',
    async (entry, plain, rest) => {
      await expectReadsAsPlain(entry, plain, rest, 'norm', true);
    },
  );

  it('a resolved versioned cite says the version was not applied, on both surfaces', async () => {
    searchLegislation.mockResolvedValue(
      pageRefiled('search-brkons-celex.json', { abbreviation: 'ABGB' }),
    );
    const result = await runToolContract(risLookupCitation, {
      citation: 'ABGB aF §140',
      in_force_as_of: '2026-10-24',
    });
    const structured = result.structuredContent as { found: boolean; resolution_note: string };
    expect(structured.found).toBe(true);
    expect(structured.resolution_note).toBe(
      `Resolved via ris_search_legislation (BrKons) — title "ABGB", § 140, in force 2026-10-24.${VERSION_NOT_APPLIED('2026-10-24')} 76 more matched — list them with ris_search_legislation title: "ABGB", section_from: "140", section_to: "140", section_type: Paragraph, in_force_as_of: "2026-10-24".`,
    );
    expect(contentText(result)).toContain(`**resolution_note**: ${structured.resolution_note}\n`);
  });

  /*
   * [entry, where its version sits, the plain cite it reads as, the rest as named] — a version
   * named after the section, or in the first norm of a ". "-joined entry, is no more applied than
   * one before it. A later provision of a comma-joined entry is named with the clause after it.
   */
  it.each<[string, string, string, readonly string[]]>([
    ['ABGB §180 Abs1 idF KindNamRÄG 2013', 'after the section', 'ABGB §180', []],
    ['BAO §299 idF 2002/I/097', 'after the section, a VwGH-number tail', 'BAO §299', []],
    ['ABGB §140 aF', 'after the section, "aF"', 'ABGB §140', []],
    [
      'MRG §16 Abs1 idF 3. WÄG Art 2',
      'after the section, an ordinal-led amending act',
      'MRG §16',
      [],
    ],
    ['ABGB aF §140, §141', 'in the law of a comma-joined entry', 'ABGB §140', ['ABGB §141']],
    [
      'ABGB §254, §255 idF 2. ErwSchG',
      'after a later provision of a comma-joined entry',
      'ABGB §254',
      ['ABGB §255 idF 2. ErwSchG'],
    ],
    [
      'ASVG §609 Abs19, §615 Abs1 Z4, jeweils idF Sozialrechts-ÄnderungsG 2004',
      'a comma-joined entry whose clause covers each provision',
      'ASVG §609',
      ['ASVG §615 Abs1 Z4, jeweils idF Sozialrechts-ÄnderungsG 2004'],
    ],
  ])(
    '"%s" (%s) sends the search "%s" sends and says the version was not applied',
    async (entry, _where, plain, rest) => {
      await expectReadsAsPlain(entry, plain, rest, 'auto', true);
    },
  );

  /*
   * [entry] — no version named in the first norm's own text: the note says nothing about one. The
   * later norms of a ". "-joined entry carry their own clause into the cite the note names; a word
   * merely containing "aF", "nF", or "idF" is no version.
   */
  it.each([
    ['ZPO §1. MRG §16 Abs1 idF 3. WÄG Art 2'],
    ['ZPO §1. ABGB aF §140'],
    ['ZPO §1. ABGB §254, §255 idF 2. ErwSchG'],
    ['ABGB §140'],
    ['VwGVG §28'],
    ['ABGB §140 aFx'],
    ['ABGB §140 naF'],
    ['ABGB §140 idFx'],
  ])('"%s" names no version of its first norm: no version sentence', async (citation) => {
    searchLegislation.mockResolvedValue(page('search-brkons-celex.json'));
    const result = await lookup({ citation, in_force_as_of: '2026-10-24' });
    expect(result.found).toBe(true);
    expect(result.resolution_note).not.toContain('was not applied');
  });

  it('a versioned cite whose year matched nothing names both the dropped year and the version', async () => {
    searchLegislation
      .mockResolvedValueOnce(zeroHits())
      .mockResolvedValueOnce(page('search-brkons-vwgvg-section-28.json'));
    const result = await lookup({
      citation: 'VwGVG 2014 idF BGBl I 2018/57 §28',
      in_force_as_of: '2026-10-25',
    });
    expect(result.resolution_note).toBe(
      `Resolved via ris_search_legislation (BrKons) — title "VwGVG", § 28, in force 2026-10-25. Title "VwGVG 2014" matched nothing, so the year was dropped.${VERSION_NOT_APPLIED('2026-10-25')}`,
    );
  });

  it('a versioned cite that misses returns no version sentence: nothing was returned', async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    const result = await lookup({ citation: 'ABGB aF §140', in_force_as_of: '2026-10-24' });
    expect(result).toEqual({
      found: false,
      kind: 'norm',
      guidance:
        "No document for ABGB § 140 in force on 2026-10-24. If the provision existed at another time, retry ris_search_legislation with title: 'ABGB', section_from/to: '140', section_type: 'Paragraph', include_all_versions: true. If the abbreviation is uncertain, search ris_search_legislation title: 'ABGB*'. State law resolves only with an explicit state hint.",
    });
  });

  it('a versioned cite that misses names the plain law in the guidance and the retry, on both surfaces', async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    const result = await runToolContract(risLookupCitation, {
      citation: 'ABGB idF BGBl I 2010/28 §988',
      in_force_as_of: '2026-10-24',
    });
    const guidance =
      "No document for ABGB § 988 in force on 2026-10-24. If the provision existed at another time, retry ris_search_legislation with title: 'ABGB', section_from/to: '988', section_type: 'Paragraph', include_all_versions: true. If the abbreviation is uncertain, search ris_search_legislation title: 'ABGB*'. State law resolves only with an explicit state hint.";
    expect(searchGazette).not.toHaveBeenCalled();
    expect(result.structuredContent).toEqual({ found: false, kind: 'norm', guidance });
    expect(readCommonMark(contentText(result))).toBe(
      `⟨strong⟩found⟨/strong⟩: false\n⟨strong⟩kind⟨/strong⟩: norm\n\n${guidance}`,
    );
  });

  it('a resolved versioned cite’s "list them" recipe carries the plain law and the requested date', async () => {
    searchLegislation.mockResolvedValue(
      pageRefiled('search-brkons-celex.json', { abbreviation: 'ABGB' }),
    );
    const result = await lookup({
      citation: 'ABGB idF 2. ErwSchG §254 Abs1',
      in_force_as_of: '2026-10-24',
    });
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({ inForceAsOf: '2026-10-24' });
    expect(result.resolution_note).toBe(
      `Resolved via ris_search_legislation (BrKons) — title "ABGB", § 254, in force 2026-10-24.${VERSION_NOT_APPLIED('2026-10-24')} 76 more matched — list them with ris_search_legislation title: "ABGB", section_from: "254", section_to: "254", section_type: Paragraph, in_force_as_of: "2026-10-24".`,
    );
  });

  /*
   * [citation, title, section] — today's reading, kept: a clause after the section with a named or
   * VwGH-number tail, which the section tail already drops.
   */
  it.each([
    ['ABGB §180 Abs1 idF KindNamRÄG 2013', 'ABGB', '180'],
    ['BAO §299 idF 2002/I/097', 'BAO', '299'],
  ])('"%s" keeps today’s reading', async (citation, title, section) => {
    searchLegislation.mockResolvedValue(zeroHits());
    await lookup({ citation });
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({ title, sectionFrom: section });
  });

  it.each([
    [
      '2. COVID-19-MaßnahmenV BGBl II 278/2021 idF BGBl II 394/2021 §11 Abs3',
      { application: 'BgblAuth', number: '278/2021', part: 'part2' },
    ],
    [
      '3. Covid-19-MaßnahmenV BGBl II 441/2021 idF BGBl II 459/2021',
      { application: 'BgblAuth', number: '441/2021', part: 'part2' },
    ],
    // The law's own gazette prefix misspelled ("BGBI"), its number still before the clause.
    [
      '4. COVID-19-SchutzmaßnahmenV BGBI II 58/2021 idF BGBl II 111/2021 §2',
      { application: 'BgblAuth', number: '58/2021', part: 'part2' },
    ],
  ])(
    '"%s" names its law by gazette number before the clause: a gazette cite, as before',
    async (citation, params) => {
      searchGazette.mockResolvedValue(zeroHits());
      const result = await lookup({ citation });
      expect(searchLegislation).not.toHaveBeenCalled();
      expect(searchGazette.mock.calls[0]?.[0]).toEqual(params);
      expect(result).toMatchObject({ found: false, kind: 'gazette' });
    },
  );

  /*
   * [entry, the bare law it reads as] — a cite naming no §/Artikel number reads as its law alone,
   * the way the bare abbreviation does (#86); a gazette number in the clause never makes it a
   * gazette cite.
   */
  const PROVISION_FREE: ReadonlyArray<[string, string]> = [
    ['ABGB idF BGBl 1970/342', 'ABGB'],
    ['ASVG idF BGBl I 2013/3', 'ASVG'],
    ['GSVG idF 19.GSVGNov BGBl 19', 'GSVG'],
    ['ABGB idF KindNamRÄG 2013', 'ABGB'],
    ['AVG idF 1982/199', 'AVG'],
  ];

  it.each(PROVISION_FREE)('"%s" reads as "%s" alone', async (entry, law) => {
    searchLegislation.mockResolvedValue(page('search-brkons-celex.json'));
    const read = await lookup({ citation: entry });
    const bare = await lookup({ citation: law });
    expect(searchGazette).not.toHaveBeenCalled();
    expect(searchCaseLaw).not.toHaveBeenCalled();
    expect(searchLegislation).toHaveBeenCalledTimes(2);
    expect(searchLegislation.mock.calls[0]?.[0]).toEqual({
      application: 'BrKons',
      inForceAsOf: todayInAustria(),
      pageSize: 100,
      title: law,
    });
    expect(searchLegislation.mock.calls[1]?.[0]).toEqual(searchLegislation.mock.calls[0]?.[0]);
    const head = `, in force ${todayInAustria()}.`;
    expect(bare.resolution_note).toContain(head);
    expect(read).toEqual({
      ...bare,
      resolution_note: bare.resolution_note!.replace(
        head,
        `${head}${VERSION_NOT_APPLIED(todayInAustria())}`,
      ),
    });
  });

  it.each(PROVISION_FREE)('"%s" under kind norm reads as "%s" alone', async (entry, law) => {
    searchLegislation.mockResolvedValue(zeroHits());
    await lookup({ citation: entry, kind: 'norm' });
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({ title: law });
  });

  /*
   * [entry, the gazette search it sends, or null for none] — a clause naming the amending act by
   * gazette number, then a Roman-numbered Artikel, cites a provision of that amending act: read as
   * before, a gazette cite under kind auto and unread under kind norm.
   */
  it.each<[string, Record<string, string> | null]>([
    [
      'AngG idF des BG 3.7.1975 BGBl 1975/418 ArtII Abs1',
      { application: 'BgblPdf', number: '418/1975' },
    ],
    [
      'EVKO. AO und AnfO idF IRÄG BGBl 1982/370 ArtX',
      { application: 'BgblPdf', number: '370/1982' },
    ],
    ['TirPGG idF LGBl 1999/1 ArtII', null],
    ['EGVG idF BGBl 1990/356 ArtIX Abs1 Z1', { application: 'BgblPdf', number: '356/1990' }],
    ['AngG idF BGBl 1975/418 Art. IX', { application: 'BgblPdf', number: '418/1975' }],
    ['AngG idF BGBl 1975/418 Art II', { application: 'BgblPdf', number: '418/1975' }],
  ])('"%s" cites an Artikel of the amending act: read as before', async (citation, params) => {
    searchGazette.mockResolvedValue(zeroHits());
    const auto = await lookup({ citation });
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(auto).toMatchObject({ found: false, kind: 'gazette' });
    if (params === null) expect(searchGazette).not.toHaveBeenCalled();
    else expect(searchGazette.mock.calls[0]?.[0]).toEqual(params);

    const norm = await lookup({ citation, kind: 'norm' });
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(norm).toEqual({ found: false, kind: 'norm', guidance: UNREADABLE_NORM(citation) });
  });

  it('a provision-free versioned cite naming an amending act by gazette is no gazette cite on either surface', async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    const result = await runToolContract(risLookupCitation, {
      citation: 'ABGB idF BGBl 1970/342',
      in_force_as_of: '2026-10-24',
    });
    const guidance =
      "No document for ABGB in force on 2026-10-24. If the provision existed at another time, retry ris_search_legislation with title: 'ABGB', include_all_versions: true. If the abbreviation is uncertain, search ris_search_legislation title: 'ABGB*'. State law resolves only with an explicit state hint.";
    expect(searchGazette).not.toHaveBeenCalled();
    expect(result.structuredContent).toEqual({ found: false, kind: 'norm', guidance });
    expect(readCommonMark(contentText(result))).toBe(
      `⟨strong⟩found⟨/strong⟩: false\n⟨strong⟩kind⟨/strong⟩: norm\n\n${guidance}`,
    );
  });

  it('a municipal plan read in a council resolution’s version is looked up by its name', async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    const result = await lookup({
      citation: 'Bebauungsplan der Stadtgemeinde Klosterneuburg idF des Beschlusses vom 28.02.03',
      in_force_as_of: '2026-10-24',
    });
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      title: 'Bebauungsplan der Stadtgemeinde Klosterneuburg',
    });
    expect(result).toMatchObject({ found: false, kind: 'norm' });
  });

  it('a provision-free versioned cite whose law is no bare name stays unclassified, as before', async () => {
    const result = await lookup({
      citation: 'COVID-19 BH Landeck Verordnung Nr. 119/2020 idF 2020/181',
    });
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(searchCaseLaw).not.toHaveBeenCalled();
    expect(searchGazette).not.toHaveBeenCalled();
    expect(result).toStrictEqual({
      found: false,
      kind: 'unknown',
      guidance: UNCLASSIFIED('COVID-19 BH Landeck Verordnung Nr. 119/2020 idF 2020/181'),
    });
  });

  it('an Artikel number no shape reads, after a clause, is not dropped with it: unread, as before', async () => {
    const citation = 'Berufshaftpflichtversicherung ABHV 2000 idF 2009 Art2.2.1';
    const result = await lookup({ citation });
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(result).toEqual({ found: false, kind: 'norm', guidance: UNREADABLE_NORM(citation) });
  });

  it('a leading CELEX names the act without the clause', async () => {
    const result = await lookup({
      citation: '32006L0022 HarmonisierungDV-RL Strassenverkehr idF 32020R1057',
    });
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(result).toEqual({
      found: false,
      kind: 'norm',
      guidance: euMiss('HarmonisierungDV-RL Strassenverkehr', null, '32006L0022', null),
    });
  });

  it('a cite opening with "idF" names no law before it: the gazette reading stays', async () => {
    searchGazette.mockResolvedValue(zeroHits());
    await lookup({ citation: 'idF BGBl 1/2000 §1' });
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(searchGazette.mock.calls[0]?.[0]).toMatchObject({ number: '1/2000' });
  });

  it('advertises the dropped version note on the tool and in citation_formats', () => {
    const norm = RIS_CITATION_FORMATS.find((format) => format.kind === 'norm')!;
    for (const surface of [risLookupCitation.description, norm.description]) {
      expect(surface).toContain('"ABGB idF 2. ErwSchG §254"');
    }
    expect(norm.description).toContain('(resolution_note says the cited version was not applied)');
  });
});

describe('risLookupCitation — a cite reads as its plain form past sub-provisions, terminal punctuation, ordinals, and suspended hyphens (#73, #77)', () => {
  const NORM_PARAMS = (title: string, section?: string, sectionType?: 'Artikel' | 'Paragraph') => ({
    application: 'BrKons',
    inForceAsOf: todayInAustria(),
    pageSize: 100,
    title,
    ...(section !== undefined && { sectionFrom: section, sectionTo: section, sectionType }),
  });

  const SZK = 'Steuer- und Zollkoordination 2004';
  const MILCH = 'Milchwirtschaftsfonds Ausgleichs- und Zuschußsystem 1990';

  /*
   * [citation, its plain form, the law and section both search]. The abbreviation-first shapes
   * sit in the #5 table; these are the section-first and bare ones. Each also has to come back
   * with the plain form's whole result, record and note included; a bare cite, which has no
   * section, has to name the same law its plain form does.
   */
  const PLAIN: ReadonlyArray<[string, string, string, string?, ('Artikel' | 'Paragraph')?]> = [
    ['AlVG 1977;', 'AlVG 1977', 'AlVG 1977'],
    ['Art. 6 (1) B-VG', 'Art 6 B-VG', 'B-VG', '6', 'Artikel'],
    ['Art 6(1) B-VG', 'Art 6 B-VG', 'B-VG', '6', 'Artikel'],
    ['Art. 6 (1) lit. a B-VG', 'Art 6 B-VG', 'B-VG', '6', 'Artikel'],
    ['Art 6 Z 2 B-VG', 'Art 6 B-VG', 'B-VG', '6', 'Artikel'],
    ['§ 6 (1a) DSG', '§ 6 DSG', 'DSG', '6', 'Paragraph'],
    ['§ 6(1) DSG', '§ 6 DSG', 'DSG', '6', 'Paragraph'],
    ['§ 4 Z 2 DSG', '§ 4 DSG', 'DSG', '4', 'Paragraph'],
    ['§ 6 Z. 2 DSG', '§ 6 DSG', 'DSG', '6', 'Paragraph'],
    ['§ 6 Abs. 1 Z. 2 DSG', '§ 6 DSG', 'DSG', '6', 'Paragraph'],
    ['§ 6 Abs. 1 Z. 2 lit. a DSG;', '§ 6 DSG', 'DSG', '6', 'Paragraph'],
    ['1. COVID-19-JuBG', '§ 1 1. COVID-19-JuBG', '1. COVID-19-JuBG'],
    ['§ 1 1. COVID-19-JuBG', '1. COVID-19-JuBG §1', '1. COVID-19-JuBG', '1', 'Paragraph'],
    // A bare title with a suspended hyphen before "und" (#77).
    ['Steuer- und Zollkoordination 2004', 'Steuer- und Zollkoordination 2004 §1', SZK],
    ['Steuer- und Zollkoordination 2004;', 'Steuer- und Zollkoordination 2004 §1', SZK],
    [MILCH, `${MILCH} §1`, MILCH],
    // Unchanged: a suspended-hyphen title with a section already read.
    [`${SZK} §5`, `§ 5 ${SZK}`, SZK, '5', 'Paragraph'],
    // Unchanged: a lowercase spaced letter joins the section.
    ['§ 448 b ZPO', '§ 448b ZPO', 'ZPO', '448b', 'Paragraph'],
    ['Art 15 a B-VG', 'Art 15a B-VG', 'B-VG', '15a', 'Artikel'],
    // Unchanged: section-first, a spaced capital joins the section too and never reaches the
    // law; only a Ziffer ("Z 2") is a sub-provision there. The index-letter drop is
    // abbreviation-first only ("ABGB §1330 A" → § 1330).
    ['Art 15 A B-VG', 'Art 15A B-VG', 'B-VG', '15A', 'Artikel'],
    ['§ 1330 A ABGB', '§ 1330A ABGB', 'ABGB', '1330A', 'Paragraph'],
    // The mark that ends the sentence a cite was copied from (#147).
    ['§ 6 DSG.', '§ 6 DSG', 'DSG', '6', 'Paragraph'],
    ['§ 6 DSG!', '§ 6 DSG', 'DSG', '6', 'Paragraph'],
  ];

  it.each(PLAIN)(
    '"%s" sends the search "%s" sends',
    async (citation, plain, title, section, sectionType) => {
      searchLegislation.mockResolvedValue(page('search-brkons-celex.json'));
      const result = await lookup({ citation });
      const reference = await lookup({ citation: plain });
      expect(searchLegislation.mock.calls[0]?.[0]).toEqual(
        NORM_PARAMS(title, section, sectionType),
      );
      expect(result).toMatchObject({ found: true, kind: 'norm' });
      if (section !== undefined) {
        expect(searchLegislation.mock.calls[1]?.[0]).toEqual(searchLegislation.mock.calls[0]?.[0]);
        expect(result).toEqual(reference);
      } else {
        expect(searchLegislation.mock.calls[1]?.[0]).toMatchObject({ title });
      }
    },
  );

  it('an ordinal-led state regulation reaches its LrKons search and misses with the plain guidance', async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    const cite = '2. DurchführungsV zum Tir JagdG 2004 §1';
    const result = await lookup({ citation: cite, state: 'tirol', in_force_as_of: '2026-10-24' });
    expect(searchLegislation.mock.calls[0]?.[0]).toEqual({
      application: 'LrKons',
      inForceAsOf: '2026-10-24',
      pageSize: 100,
      title: '2. DurchführungsV zum Tir JagdG 2004',
      sectionFrom: '1',
      sectionTo: '1',
      sectionType: 'Paragraph',
      state: 'tirol',
    });
    expect(result).toEqual({
      found: false,
      kind: 'norm',
      guidance:
        "No document for 2. DurchführungsV zum Tir JagdG 2004 § 1 in force on 2026-10-24. It was also searched as \"2. Durchführungsverordnung zum Tir Jagdgesetz 2004\". If the provision existed at another time, retry ris_search_legislation with title: '2. DurchführungsV zum Tir JagdG 2004 ODER 2. Durchführungsverordnung zum Tir Jagdgesetz 2004', section_from/to: '1', section_type: 'Paragraph', scope: 'tirol', include_all_versions: true. If the abbreviation is uncertain, search ris_search_legislation title: '2. DurchführungsV zum Tir JagdG ODER 2. Durchführungsverordnung zum Tir Jagdgesetz*', scope: 'tirol'.",
    });
  });

  it.each([
    // A day of the month and a month name is a date, never an ordinal-led law.
    '12. Mai',
    '3. Juli 2020',
    '12.Mai',
    '1. Jänner 2021',
    '28. Feber',
    // A hyphen before a word other than "und" suspends nothing, so the bare title names no law.
    'Steuer- Zollkoordination 2004',
  ])('"%s" names no law: unclassified, nothing searched', async (citation) => {
    const result = await lookup({ citation });
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(result).toEqual({ found: false, kind: 'unknown', guidance: expect.any(String) });
  });

  it('a date is unclassified on both surfaces, its guidance the plain unknown one', async () => {
    const result = await runToolContract(risLookupCitation, { citation: '3. Juli 2020' });
    const structured = result.structuredContent as { guidance: string };
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(result.structuredContent).toMatchObject({ found: false, kind: 'unknown' });
    expect(structured.guidance).toMatch(/^Could not classify '3\. Juli 2020'\./);
    expect(contentText(result)).toBe(
      `**found**: false\n**kind**: unknown\n\n${structured.guidance}`,
    );
  });

  // [citation, kind, the cite the guidance names (default: the citation)]
  it.each<[string, string, string?]>([
    // A date names no law before it.
    ['12. Mai §1', 'auto'],
    ['3. Juli 2020 Art 5', 'auto'],
    ['12. Mai ErwGr 5', 'auto'],
    ['12. Mai', 'norm'],
    ['3. Juli 2020', 'norm'],
    // A section sign with no number, once its ";" is dropped.
    ['DSG §;', 'auto', 'DSG §'],
    // An attached keyword with no value is no sub-provision, nor is a word that only starts like one.
    ['DSG §4Abs', 'auto'],
    ['DSG §4Abs1(2)litbcZ', 'auto'],
    ['DSG §4Zx', 'auto'],
    // The part after a ". " names no law with a provision, so nothing reads as a second norm (#76).
    ['ZPO §179. Siehe auch', 'auto'],
    ['ZPO §179. Abs 2', 'auto'],
    ['ZPO §179(1). ZPO', 'auto'],
  ])(
    '"%s" (kind %s) names no law it can read: unread, nothing searched',
    async (citation, kind, read = citation) => {
      const result = await lookup({ citation, kind });
      expect(searchLegislation).not.toHaveBeenCalled();
      expect(result).toEqual({ found: false, kind: 'norm', guidance: UNREADABLE_NORM(read) });
    },
  );

  it('a date after a ". " still splits off, so the norm before it resolves', async () => {
    searchLegislation.mockResolvedValue(page('search-brkons-celex.json'));
    const result = await lookup({ citation: 'ZPO §1. 12. Mai §2' });
    expect(searchLegislation).toHaveBeenCalledTimes(1);
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({ title: 'ZPO', sectionFrom: '1' });
    expect(result.resolution_note).toContain('The entry also cites 12. Mai §2');
  });

  it('a miss names the law and section read, not the sub-provision', async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    const result = await lookup({ citation: '§ 4 Z 2 DSG', in_force_as_of: '2026-10-24' });
    expect(result).toEqual({
      found: false,
      kind: 'norm',
      guidance:
        "No document for DSG § 4 in force on 2026-10-24. If the provision existed at another time, retry ris_search_legislation with title: 'DSG', section_from/to: '4', section_type: 'Paragraph', include_all_versions: true. If the abbreviation is uncertain, search ris_search_legislation title: 'DSG*'. State law resolves only with an explicit state hint.",
    });
  });

  it('a resolution reaches both surfaces, its note naming the plain cite', async () => {
    searchLegislation.mockResolvedValue(page('search-brkons-celex.json'));
    const result = await runToolContract(risLookupCitation, {
      citation: 'Art. 6 (1) B-VG;',
      in_force_as_of: '2026-10-24',
    });
    const structured = result.structuredContent as { found: boolean; resolution_note: string };
    expect(result.isError).toBeFalsy();
    expect(structured.found).toBe(true);
    expect(structured.resolution_note).toMatch(
      /^Resolved via ris_search_legislation \(BrKons\) — title "B-VG", Art 6, in force 2026-10-24\./,
    );
    expect(contentText(result)).toContain(`**resolution_note**: ${structured.resolution_note}`);
  });

  it('a provision without a law in a new shape is answered offline on both surfaces', async () => {
    const result = await runToolContract(risLookupCitation, { citation: 'Art6(1);' });
    const guidance = `'Art6(1)' names a provision, Art 6, but no law, so nothing was searched. Add the law's abbreviation: '<abbr> Art 6'. Formats: ris_list_reference topic citation_formats.`;
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(result.structuredContent).toEqual({ found: false, kind: 'norm', guidance });
    expect(readCommonMark(contentText(result))).toBe(
      `⟨strong⟩found⟨/strong⟩: false\n⟨strong⟩kind⟨/strong⟩: norm\n\n${guidance}`,
    );
  });

  it('advertises the ordinal-led form and the dropped sub-provisions and ";" on the tool and in citation_formats', () => {
    const norm = RIS_CITATION_FORMATS.find((format) => format.kind === 'norm')!;
    for (const surface of [risLookupCitation.description, norm.description]) {
      expect(surface).toContain('"1. COVID-19-JuBG');
      expect(surface).toContain('"(1)")');
      expect(surface).toContain(
        'A mark closing the sentence a citation was copied from ("§ 6 DSG."',
      );
    }
    expect(norm.description).toContain('("12. Mai") is a date, never a law');
  });

  it('a suspended-hyphen title classifies as a norm and misses on both surfaces, as a forced norm too', async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    const auto = await runToolContract(risLookupCitation, {
      citation: SZK,
      in_force_as_of: '2026-10-24',
    });
    const forced = await lookup({ citation: SZK, kind: 'norm', in_force_as_of: '2026-10-24' });
    const guidance = `No document for ${SZK} in force on 2026-10-24. If the provision existed at another time, retry ris_search_legislation with title: '${SZK}', include_all_versions: true. If the abbreviation is uncertain, search ris_search_legislation title: '${SZK}*'. State law resolves only with an explicit state hint.`;
    expect(auto.structuredContent).toEqual({ found: false, kind: 'norm', guidance });
    expect(readCommonMark(contentText(auto))).toBe(
      `⟨strong⟩found⟨/strong⟩: false\n⟨strong⟩kind⟨/strong⟩: norm\n\n${guidance}`,
    );
    expect(forced).toEqual(auto.structuredContent);
    // Each run searches the cite, then — its year matching nothing — the cite without it (#80).
    const [autoFirst, autoRetry, forcedFirst, forcedRetry] = searchLegislation.mock.calls.map(
      ([params]) => params as object,
    );
    expect(searchLegislation).toHaveBeenCalledTimes(4);
    expect(forcedFirst).toEqual(autoFirst);
    expect(autoRetry).toEqual({ ...autoFirst, title: 'Steuer- und Zollkoordination' });
    expect(forcedRetry).toEqual(autoRetry);
  });

  it('a forced case-number route drops a terminal ";" too (#147)', async () => {
    searchCaseLaw.mockResolvedValue(zeroHits());
    await lookup({ citation: 'Ro 2026/03/0016;', kind: 'case_number', court: 'vwgh' });
    expect(searchCaseLaw.mock.calls[0]?.[0]).toMatchObject({ caseNumber: 'Ro 2026/03/0016' });
  });
});

describe('risLookupCitation — a trailing "allg" (whole-act reference) is dropped (#67)', () => {
  // [cite with "allg", the same cite without it, the title both search (null: an offline EU miss)]
  it.each([
    ['KO allg', 'KO', 'KO'],
    ['AHVB 1986 allg', 'AHVB 1986', 'AHVB 1986'],
    ['DSGVO allg', 'DSGVO', null],
    ['32016R0679 DSGVO allg', '32016R0679 DSGVO', null],
    // A terminal ";" goes first, and an ordinal-led abbreviation is a bare one too (#73).
    ['KO allg;', 'KO', 'KO'],
    ['1. COVID-19-JuBG allg', '1. COVID-19-JuBG', '1. COVID-19-JuBG'],
  ])('"%s" resolves exactly as "%s" does', async (withAllg, plain, title) => {
    searchLegislation.mockResolvedValue(page('search-brkons-celex.json'));
    const result = await lookup({ citation: withAllg });
    const reference = await lookup({ citation: plain });
    expect(result).toEqual(reference);
    if (title === null) {
      expect(searchLegislation).not.toHaveBeenCalled();
      expect(result).toStrictEqual({
        found: false,
        kind: 'norm',
        guidance: euMiss('DSGVO', 'Regulation (EU) 2016/679', '32016R0679', null),
      });
    } else {
      expect(searchLegislation).toHaveBeenCalledTimes(2);
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({ title });
      expect(searchLegislation.mock.calls[0]?.[0]).not.toHaveProperty('sectionFrom');
      expect(searchLegislation.mock.calls[1]?.[0]).toEqual(searchLegislation.mock.calls[0]?.[0]);
    }
  });

  it('drops it under a forced kind: "norm" too', async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    await lookup({ citation: 'KO allg', kind: 'norm' });
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({ title: 'KO' });
  });

  it.each([
    // A law's own "Allg" is capitalized and never the cite's trailing word on its own.
    ['Allg GAG', { title: 'Allg GAG' }],
    ['GdO Allg Krnt 1998', { title: 'GdO Allg Krnt 1998' }],
    ['ABGB Allg', { title: 'ABGB Allg' }],
    // Not a standalone token.
    ['VwRallg', { title: 'VwRallg' }],
    ['EURallg', { title: 'EURallg' }],
    // A cite with a section keeps its own parse.
    ['StGB §28 allg', { title: 'StGB', sectionFrom: '28' }],
  ])('leaves "%s" as written', async (citation, params) => {
    searchLegislation.mockResolvedValue(zeroHits());
    await lookup({ citation });
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject(params);
  });
});

describe('risLookupCitation — a recital cite is answered offline (#67)', () => {
  // A cite that still reached RIS would come back found: true from this page.
  beforeEach(() => {
    searchLegislation.mockResolvedValue(page('search-brkons-celex.json'));
  });

  it.each([
    'ErwGr 47 DSGVO',
    'ErwGr47 DSGVO',
    'Erwägungsgrund 141 DSGVO',
    'Erwaegungsgrund 5 DSGVO',
  ])('section-first "%s" gets the same EU miss as "DSGVO ErwGr47"', async (citation) => {
    const result = await lookup({ citation });
    const reference = await lookup({ citation: 'DSGVO ErwGr47' });
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(result).toEqual(reference);
    expect(result.guidance).toBe(
      `DSGVO is EU law: Regulation (EU) 2016/679, CELEX 32016R0679. ${RIS_DOES_NOT_CONSOLIDATE} Read it on EUR-Lex: ${EUR_LEX}32016R0679.`,
    );
  });

  it('a section-first recital keeps the EU miss under a state hint', async () => {
    const result = await lookup({ citation: 'ErwGr 47 DSGVO', state: 'wien' });
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(result).toStrictEqual({
      found: false,
      kind: 'norm',
      guidance: euMiss('DSGVO', 'Regulation (EU) 2016/679', '32016R0679', null),
    });
  });

  // [citation, its act (null: none cited), recital number]
  const RECITALS: ReadonlyArray<[string, string | null, string]> = [
    ['DSRL-PJ ErwGr37', 'DSRL-PJ', '37'],
    ['XYZ ErwGr5', 'XYZ', '5'],
    ['ErwGr 37 DSRL-PJ', 'DSRL-PJ', '37'],
    ['Erwägungsgrund 47', null, '47'],
    ['ErwGr 47', null, '47'],
  ];

  it.each(RECITALS)(
    '"%s" — a recital of an act outside the EU-act set, or of none — searches nothing',
    async (citation, act, recital) => {
      const result = await lookup({ citation });
      expect(searchLegislation).not.toHaveBeenCalled();
      const cited = act === null ? `recital ${recital} but no act` : `recital ${recital} of ${act}`;
      expect(result).toEqual({
        found: false,
        kind: 'norm',
        guidance: `'${citation}' cites ${cited}. Only EU acts carry recitals, and RIS does not consolidate EU law, so nothing was searched. Find the act on EUR-Lex: https://eur-lex.europa.eu.`,
      });
    },
  );

  it('labels a CELEX and a bare recital by the CELEX it names', async () => {
    const result = await lookup({ citation: '32016R0679 ErwGr 82' });
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(result.guidance).toBe(
      `ErwGr 82 of CELEX 32016R0679 is EU law. ${RIS_DOES_NOT_CONSOLIDATE} Read it on EUR-Lex: ${EUR_LEX}32016R0679.`,
    );
  });
});

describe('risLookupCitation — a leading CELEX is read only under kind auto or norm (#67)', () => {
  it('a forced kind: "case_number" searches the citation as given, its leading CELEX kept', async () => {
    searchCaseLaw.mockResolvedValue(zeroHits());
    await lookup({ citation: '32016R0679 Ro 2020/01/0001', kind: 'case_number', court: 'vwgh' });
    expect(searchCaseLaw).toHaveBeenCalledTimes(1);
    expect(searchCaseLaw.mock.calls[0]?.[0]).toMatchObject({
      caseNumber: '32016R0679 Ro 2020/01/0001',
    });
  });

  it('a forced kind: "case_number" never turns an EU case-law CELEX into an offline answer', async () => {
    searchCaseLaw.mockResolvedValue(zeroHits());
    const result = await lookup({
      citation: '62014CJ0362 Schrems',
      kind: 'case_number',
      court: 'vwgh',
    });
    expect(searchCaseLaw.mock.calls[0]?.[0]).toMatchObject({ caseNumber: '62014CJ0362 Schrems' });
    expect(result.kind).toBe('case_number');
  });
});

const CJEU_GUIDANCE = (cite: string, court: string, celex: string) =>
  `'${cite}' cites EU case law: a decision of ${court}, CELEX ${celex}. RIS holds Austrian law and decisions only, so nothing was searched. Read it on EUR-Lex: ${EUR_LEX}${celex}.`;

describe('risLookupCitation — a leading EU case-law CELEX is named as an EU court decision (#67)', () => {
  // A cite that still reached RIS would come back found: true from these pages.
  beforeEach(() => {
    searchLegislation.mockResolvedValue(page('search-brkons-celex.json'));
    searchCaseLaw.mockResolvedValue(page('search-vfgh-gz-joined.json'));
    searchGazette.mockResolvedValue(page('search-brkons-celex.json'));
  });

  // Real norms_cited strings (vwgh, justiz): [citation, court named, CELEX]
  const CJEU_CITES: ReadonlyArray<[string, string, string]> = [
    ['62014CJ0362 Schrems', 'the Court of Justice of the European Union', '62014CJ0362'],
    [
      '62021CJ0300 Österreichische Post VORAB',
      'the Court of Justice of the European Union',
      '62021CJ0300',
    ],
    [
      '62009TJ0332 Electrabel / Europäische Kommission',
      'the General Court of the European Union',
      '62009TJ0332',
    ],
  ];

  it.each(CJEU_CITES)(
    '"%s" returns kind unknown naming the court decision, with no RIS request',
    async (citation, court, celex) => {
      const result = await lookup({ citation });
      expect(searchLegislation).not.toHaveBeenCalled();
      expect(searchCaseLaw).not.toHaveBeenCalled();
      expect(searchGazette).not.toHaveBeenCalled();
      expect(result).toEqual({
        found: false,
        kind: 'unknown',
        guidance: CJEU_GUIDANCE(citation, court, celex),
      });
      for (const absent of ['is EU law', 'does not consolidate', 'ris_search_legislation']) {
        expect(result.guidance).not.toContain(absent);
      }
    },
  );

  it('keeps kind: "norm" when the route is forced, with the same guidance', async () => {
    const result = await lookup({ citation: '62014CJ0362 Schrems', kind: 'norm' });
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(result).toEqual({
      found: false,
      kind: 'norm',
      guidance: CJEU_GUIDANCE(
        '62014CJ0362 Schrems',
        'the Court of Justice of the European Union',
        '62014CJ0362',
      ),
    });
  });

  it('stays a result through the production output parse, guidance on both surfaces', async () => {
    const result = await runToolContract(risLookupCitation, { citation: '62014CJ0362 Schrems' });
    const guidance = CJEU_GUIDANCE(
      '62014CJ0362 Schrems',
      'the Court of Justice of the European Union',
      '62014CJ0362',
    );
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({ found: false, kind: 'unknown', guidance });
    expect((result.content[0] as { text: string }).text).toBe(
      `**found**: false\n**kind**: unknown\n\n${guidance}`,
    );
  });
});

describe('risLookupCitation — the EU-act, comma-joined, ". "-joined, short-form, version-note, and sub-provision parsing stays linear in the citation length (#67, #72, #73, #76, #81, #82, #86)', () => {
  it.each([
    [
      'repeated attached parentheses after a section',
      (n: number) => `DSG §1${'(1)'.repeat(Math.floor(n / 3))}x`,
    ],
    [
      'repeated spaced parentheses after a section-first number',
      (n: number) => `§ 1 ${'(1) '.repeat(Math.floor(n / 4))}DSG`,
    ],
    [
      'repeated parentheses after a section with no law',
      (n: number) => `Art6${'(1)'.repeat(Math.floor(n / 3))}x`,
    ],
    [
      'repeated attached "Abs.1" after a section',
      (n: number) => `IPRG §4${'Abs.1'.repeat(Math.floor(n / 5))}!`,
    ],
    [
      'repeated attached "Abs.1" after an Artikel',
      (n: number) => `B-VG Art4${'Abs.1'.repeat(Math.floor(n / 5))}!`,
    ],
    [
      'one long line of attached "Abs.1" ending in a break',
      (n: number) => `IPRG §4${'Abs.1'.repeat(Math.floor(n / 5))}\ny`,
    ],
    [
      'breaks throughout attached "Abs. 1"',
      (n: number) => `IPRG §4${'Abs.\r\n1'.repeat(Math.floor(n / 7))}!`,
    ],
    [
      'unclosed parentheses after a section-first number',
      (n: number) => `§ 1 ${'(1'.repeat(n / 2)} DSG`,
    ],
    [
      'nested parentheses after a section-first number',
      (n: number) => `§ 1 ${'(1'.repeat(Math.floor(n / 4))}${')'.repeat(Math.floor(n / 4))} DSG`,
    ],
    ['repeated spaced "Z" with no number', (n: number) => `§ 1 ${'Z '.repeat(n / 2)}DSG`],
    ['repeated "Z." sub-provisions', (n: number) => `§ 1 ${'Z. 2 '.repeat(n / 5)}x`],
    ['repeated spaced lowercase letters', (n: number) => `DSG §1${' a'.repeat(n / 2)}`],
    [
      'repeated spaced capitals after a section-first number',
      (n: number) => `§ 1 ${'A '.repeat(n / 2)}x`,
    ],
    [
      'repeated section-first numbers before a spaced "Z"',
      (n: number) => '§ 1 Z '.repeat(Math.floor(n / 6)),
    ],
    [
      'repeated Artikel numbers before a spaced capital',
      (n: number) => 'Art 1 A '.repeat(Math.floor(n / 8)),
    ],
    ['a whitespace run after a section-first spaced "Z"', (n: number) => `§ 1 Z${' '.repeat(n)}x`],
    ['repeated ordinals before a law', (n: number) => `${'1. '.repeat(Math.floor(n / 3))}x §1`],
    ['repeated ordinals and nothing else', (n: number) => '1.'.repeat(n / 2)],
    ['a run of semicolons after a section', (n: number) => `AbgEO §53${';'.repeat(n)}x`],
    ['a run of semicolons at the end', (n: number) => `AbgEO §53${';'.repeat(n)}`],
    ['repeated terminal commas', (n: number) => `B-VG Art7${','.repeat(n)}`],
    ['repeated hyphen-space pairs before "und"', (n: number) => `A${'- '.repeat(n / 2)}und`],
    ['repeated suspended-hyphen words', (n: number) => `${'Ab- und '.repeat(Math.floor(n / 8))}Cd`],
    [
      'repeated suspended-hyphen words before a hyphen',
      (n: number) => `${'Ab- und '.repeat(Math.floor(n / 8))}-`,
    ],
    ['repeated dates', (n: number) => '12. Mai '.repeat(Math.floor(n / 8))],
    ['repeated dates before a section', (n: number) => `${'12. Mai '.repeat(Math.floor(n / 8))}§1`],
    [
      'one long line of dates ending in a break',
      (n: number) => `${'12. Mai '.repeat(Math.floor(n / 8))}\n§1`,
    ],
    ['breaks throughout dates', (n: number) => `${'12.\r\nMai \r\n'.repeat(Math.floor(n / 11))}§1`],
    ['repeated ". "-joined norms', (n: number) => 'ZPO §1. '.repeat(Math.floor(n / 8))],
    [
      'repeated words after a ". ", none naming a provision',
      (n: number) => `ZPO §1. ${'a. '.repeat(Math.floor(n / 3))}x`,
    ],
    [
      'repeated sub-provision keywords before a "."',
      (n: number) => `ZPO §1 ${'Abs. '.repeat(Math.floor(n / 5))}x`,
    ],
    ['repeated ". " with no law after', (n: number) => `ZPO §1${'. '.repeat(n / 2)}x`],
    ['repeated "§1. "', (n: number) => '§1. '.repeat(n / 4)],
    [
      'repeated ordinals after a ". "',
      (n: number) => `ZPO §1. ${'1. '.repeat(Math.floor(n / 3))}x §2`,
    ],
    [
      'repeated section signs with no number after a ". "',
      (n: number) => `ZPO §1. x${' §'.repeat(n / 2)}`,
    ],
    [
      'a whitespace run before a section sign with no number, after a ". "',
      (n: number) => `ZPO §1. x${' '.repeat(n)}§`,
    ],
    [
      'one long line of ". "-joined norms ending in a break',
      (n: number) => `${'ZPO §1. '.repeat(Math.floor(n / 8))}\ny`,
    ],
    [
      'breaks throughout a ". "-joined entry',
      (n: number) => `${'ZPO §1.  \r\n'.repeat(Math.floor(n / 10))}ZPO §2`,
    ],
    [
      'repeated norms ending in "2. Satz"',
      (n: number) => 'EO §85 Abs2 2. Satz. '.repeat(Math.floor(n / 21)),
    ],
    [
      'one long line of norms ending in "2. Satz", ending in a break',
      (n: number) => `${'EO §85 Abs2 2. Satz. '.repeat(Math.floor(n / 21))}\ny`,
    ],
    [
      'breaks throughout norms ending in "2. Satz"',
      (n: number) => 'EO §85 Abs2 2.\r\nSatz.  \r\n'.repeat(Math.floor(n / 23)),
    ],
    [
      'repeated "idF 3. "',
      (n: number) => `MRG §16 ${'idF 3. '.repeat(Math.floor(n / 7))}WÄG Art 2`,
    ],
    [
      'repeated "idF des 3. "',
      (n: number) => `MRG §16 ${'idF des 3. '.repeat(Math.floor(n / 11))}WÄG Art 2`,
    ],
    [
      'one long line of "idF 3. " ending in a break',
      (n: number) => `MRG §16 ${'idF 3. '.repeat(Math.floor(n / 7))}\nWÄG Art 2`,
    ],
    [
      'breaks throughout "idF 3. "',
      (n: number) => `MRG §16 ${'idF\r\n3.\r\n'.repeat(Math.floor(n / 9))}WÄG Art 2`,
    ],
  ] as const)('%s', { timeout: 0 }, async (_shape, build) => {
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution(build, {}, 1_250);
  });

  it.each([
    ['an ordinal digit run', (n: number) => `${'1'.repeat(n)}. COVID-19-JuBG §1`],
    ['a day-of-month digit run before a month', (n: number) => `${'1'.repeat(n)}. Mai §1`],
    ['a section-first digit run before a parenthesis', (n: number) => `§ ${'1'.repeat(n)}(1) DSG`],
    [
      'a section-first digit run before a spaced capital',
      (n: number) => `§ ${'1'.repeat(n)} A ABGB`,
    ],
    ['an Artikel digit run before a Ziffer', (n: number) => `Art ${'1'.repeat(n)} Z 2 B-VG`],
    ['an attached sub-provision digit run', (n: number) => `IPRG §4Abs.${'1'.repeat(n)}!`],
    ['adjacent lowercase sub-provisions', (n: number) => `Art6${'abs1'.repeat(n / 4)}`],
    ['alternating attached sub-provisions', (n: number) => `DSG §4${'litbAbs1'.repeat(n / 8)}Z`],
    ['article markers in a title', (n: number) => `BG ${'Art2bis '.repeat(n / 8)}Art3`],
    ['a ". "-joined entry ending in a digit run', (n: number) => `ZPO §1. ZPO §${'1'.repeat(n)}`],
    ['a digit run before a ". "', (n: number) => `ZPO §${'1'.repeat(n)}. ZPO §2`],
    ['an ordinal digit run after a ". "', (n: number) => `EO §85 Abs2. ${'2'.repeat(n)}. EO §86`],
    [
      'an ordinal digit run after "idF"',
      (n: number) => `MRG §16 Abs1 idF ${'3'.repeat(n)}. WÄG Art 2`,
    ],
  ])('%s, across the full 5k–320k span', { timeout: 0 }, async (_shape, build) => {
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution(build, {});
  });

  it.each([
    ['a leading CELEX before a whitespace run', (n: number) => `32016R0679${' '.repeat(n)}x`],
    ['a comma before a whitespace run', (n: number) => `DSG §1,${' '.repeat(n)}x`],
    [
      'repeated commas before section signs',
      (n: number) => `DSG §1${', §'.repeat(Math.floor(n / 3))}`,
    ],
    [
      'repeated commas before Artikel words',
      (n: number) => `DSG §1${', art '.repeat(Math.floor(n / 6))}`,
    ],
    [
      'repeated comma-joined provisions',
      (n: number) => `DSG §1${', §2'.repeat(Math.floor(n / 4))}`,
    ],
    ['a recital marker after a whitespace run', (n: number) => `DSGVO${' '.repeat(n)}ErwGr`],
    ['repeated recital cites', (n: number) => `DSGVO ${'ErwGr1 x '.repeat(Math.floor(n / 9))}`],
    [
      'repeated sub-provisions after a section',
      (n: number) => `Art6 ${'Abs1 '.repeat(Math.floor(n / 5))}`,
    ],
    ['one long line ending in a break', (n: number) => `${'§1 x'.repeat(Math.floor(n / 4))}\ny`],
    ['breaks throughout', (n: number) => `DSG §1,${'  \r\n'.repeat(Math.floor(n / 4))}§2`],
  ] as const)('%s', { timeout: 0 }, async (_shape, build) => {
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution(build, {}, 1_250);
  });

  it('a leading CELEX-shaped digit run, across the full 5k–320k span', { timeout: 0 }, async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution((n) => `32016R${'0'.repeat(n)} DSGVO`, {});
  });

  it.each([
    ['a section before a whitespace run', (n: number) => `§1${' '.repeat(n)}x`],
    [
      'repeated sub-provision openers with no number',
      (n: number) => `§1${' Abs'.repeat(Math.floor(n / 4))}`,
    ],
    ['repeated section signs with no number', (n: number) => `${'§'.repeat(n)} x`],
    [
      'repeated sub-provisions ending in a word',
      (n: number) => `Art6${' Z1'.repeat(Math.floor(n / 3))} x`,
    ],
  ] as const)('a provision without a law: %s', { timeout: 0 }, async (_shape, build) => {
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution(build, {}, 1_250);
  });

  it('a provision without a law: a section digit run, across the full 5k–320k span', {
    timeout: 0,
  }, async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution((n) => `§${'1'.repeat(n)} Abs`, {});
  });

  it.each([
    [
      'repeated lowercase sub-provisions ending in a word',
      (n: number) => `Art6${' abs1'.repeat(Math.floor(n / 5))} x`,
    ],
    ['a section-first recital before a whitespace run', (n: number) => `ErwGr 1${' '.repeat(n)}x`],
    [
      'repeated section-first recital markers',
      (n: number) => `ErwGr 1 ${'ErwGr 1 '.repeat(Math.floor(n / 8))}`,
    ],
    ['a recital marker before a whitespace run', (n: number) => `ErwGr${' '.repeat(n)}1 x`],
    ['an abbreviation before a whitespace run and "allg"', (n: number) => `KO${' '.repeat(n)}allg`],
    [
      'many abbreviation words before "allg"',
      (n: number) => `${'Ab '.repeat(Math.floor(n / 3))}allg`,
    ],
  ] as const)('%s', { timeout: 0 }, async (_shape, build) => {
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution(build, {}, 1_250);
  });

  it('a recital digit run, across the full 5k–320k span', { timeout: 0 }, async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution((n) => `ErwGr ${'1'.repeat(n)} XYZ`, {});
  });

  // An EU act cited by its number (#83): designator words, digit runs, and whitespace runs.
  it.each([
    [
      'a long designator word',
      (n: number) => `${'Geldwäsche'.repeat(Math.floor(n / 10))}richtlinie 2024/1640/EU Art1`,
    ],
    [
      'a long word that never ends in a designator',
      (n: number) => `${'richtlinie'.repeat(Math.floor(n / 10))}x 2024/1640/EU Art1`,
    ],
    ['a whitespace run after the designator', (n: number) => `RL${' '.repeat(n)}2006/123/EG Art1`],
    ['a whitespace run in a bare act number', (n: number) => `VO (EG)${' '.repeat(n)}178/2002`],
    ['repeated designators', (n: number) => `${'RL '.repeat(Math.floor(n / 3))}2006/123/EG Art1`],
    [
      'one long line of designators ending in a break',
      (n: number) => `${'RL '.repeat(Math.floor(n / 3))}\n2006/123/EG`,
    ],
    [
      'breaks throughout a bare act number',
      (n: number) => `RL${'  \r\n'.repeat(Math.floor(n / 4))}2006/123/EG`,
    ],
  ] as const)('%s', { timeout: 0 }, async (_shape, build) => {
    searchLegislation.mockResolvedValue(zeroHits());
    searchCaseLaw.mockResolvedValue(zeroHits());
    await expectLinearResolution(build, {}, 1_250);
  });

  it.each([
    ['a long digit run in an act number', (n: number) => `RL ${'1'.repeat(n)}/123/EG Art1`],
    ['a long digit run in a bare act number', (n: number) => `VO (EG) ${'1'.repeat(n)}/2002`],
    ['a long digit run with no closing type', (n: number) => `RL 2006/${'1'.repeat(n)}`],
  ])('%s, across the full 5k–320k span', { timeout: 0 }, async (_shape, build) => {
    searchLegislation.mockResolvedValue(zeroHits());
    searchCaseLaw.mockResolvedValue(zeroHits());
    await expectLinearResolution(build, {});
  });

  // A long title's " - <short form>" (#81), and a version note before or after the section (#82, #86).
  it.each([
    [
      'a long run of " - " before a short form',
      (n: number) => `A${' - '.repeat(Math.floor(n / 3))}B §1`,
    ],
    [
      'repeated " - <word>" with no provision after any',
      (n: number) => `A${' - B'.repeat(Math.floor(n / 4))} x §1`,
    ],
    [
      'repeated short forms after a whole cite',
      (n: number) => `ASVG §1${' - B §1'.repeat(Math.floor(n / 7))}`,
    ],
    [
      'repeated unmatched subjects after a dash',
      (n: number) => `A${' - LUFT §1'.repeat(Math.floor(n / 10))}`,
    ],
    [
      'a whitespace run between a short form and its provision',
      (n: number) => `A - B${' '.repeat(n)}§1`,
    ],
    ['a whitespace run after a short form’s year', (n: number) => `A - B 2004${' '.repeat(n)}x`],
    [
      'repeated sub-provisions before a dash',
      (n: number) => `ASVG §1${' Abs1'.repeat(Math.floor(n / 5))} - ABGB §1`,
    ],
    [
      'repeated sub-provisions and a word before a dash',
      (n: number) => `ASVG §1${' Abs1'.repeat(Math.floor(n / 5))} x - ABGB §1`,
    ],
    ['repeated section signs before a dash', (n: number) => `A ${'§'.repeat(n)} - B §1`],
    [
      'repeated Artikel numbers before a dash',
      (n: number) => `A${' Art 1'.repeat(Math.floor(n / 6))} - B §1`,
    ],
    [
      'one long line of " - <word>" ending in a break',
      (n: number) => `${'A - B '.repeat(Math.floor(n / 6))}\n§1`,
    ],
    ['breaks throughout " - "', (n: number) => `A${' -\r\n'.repeat(Math.floor(n / 4))}B §1`],
    [
      'a long clause before the section',
      (n: number) => `ABGB idF ${'X '.repeat(Math.floor(n / 2))}§1`,
    ],
    [
      'a repeated "idF " run before the section',
      (n: number) => `ABGB ${'idF '.repeat(Math.floor(n / 4))}§1`,
    ],
    [
      'a repeated "idF " run with no section',
      (n: number) => `ABGB ${'idF '.repeat(Math.floor(n / 4))}`,
    ],
    [
      'a repeated "idF " run before a gazette number',
      (n: number) => `ABGB ${'idF '.repeat(Math.floor(n / 4))}BGBl 1/2000`,
    ],
    [
      'repeated " aF" before the section',
      (n: number) => `ABGB${' aF'.repeat(Math.floor(n / 3))} §1`,
    ],
    ['a whitespace run before "idF"', (n: number) => `ABGB${' '.repeat(n)}idF BGBl 1/2000`],
    [
      'repeated gazette prefixes in a clause with no section',
      (n: number) => `ABGB idF ${'BGBl '.repeat(Math.floor(n / 5))}1970/342`,
    ],
    [
      'one long line of a clause ending in a break',
      (n: number) => `ABGB idF ${'X '.repeat(Math.floor(n / 2))}\n§1`,
    ],
    [
      'breaks throughout an "idF" run',
      (n: number) => `ABGB${' idF\r\n'.repeat(Math.floor(n / 6))}§1`,
    ],
    [
      'repeated Artikel words after a gazette number in a clause',
      (n: number) => `ABGB idF BGBl 1/2000${' Art'.repeat(Math.floor(n / 4))}`,
    ],
    [
      'a whitespace run after an Artikel word in a clause',
      (n: number) => `ABGB idF BGBl 1/2000 Art${' '.repeat(n)}x`,
    ],
    [
      'repeated gazette prefixes before a Roman-numbered Artikel',
      (n: number) => `ABGB idF ${'BGBl '.repeat(Math.floor(n / 5))}1/2000 ArtII`,
    ],
  ] as const)('%s', { timeout: 0 }, async (_shape, build) => {
    searchLegislation.mockResolvedValue(zeroHits());
    searchGazette.mockResolvedValue(zeroHits());
    await expectLinearResolution(build, {}, 1_250);
  });

  it.each([
    [
      'a long gazette number in a clause after the section',
      (n: number) => `ABGB §167 idF BGBl I ${'1'.repeat(n)}/2013`,
    ],
    [
      'a long gazette number in a clause before the section',
      (n: number) => `ABGB idF BGBl I ${'1'.repeat(n)}/2010 §988`,
    ],
    ['a long word after a dash', (n: number) => `A - ${'B'.repeat(n)} §1`],
    ['a long digit run in the word after a dash', (n: number) => `A - B${'1'.repeat(n)} §1`],
    [
      'a long Roman numeral after an Artikel in a clause',
      (n: number) => `ABGB idF BGBl 1/2000 Art${'I'.repeat(n)}x`,
    ],
  ])('%s, across the full 5k–320k span', { timeout: 0 }, async (_shape, build) => {
    searchLegislation.mockResolvedValue(zeroHits());
    searchGazette.mockResolvedValue(zeroHits());
    await expectLinearResolution(build, {});
  });

  // A resolved cite, its own text read for the version it names (#82, #86).
  it.each([
    ['repeated " a" words before the section', (n: number) => `ABGB${' a'.repeat(n / 2)} §1`],
    ['repeated " id" words before the section', (n: number) => `ABGB${' id'.repeat(n / 5)} §1`],
    ['repeated " aFx" words after the section', (n: number) => `ABGB §1${' aFx'.repeat(n / 5)}`],
    [
      'one long line of " idFx" words ending in a break',
      (n: number) => `ABGB §1${' idFx'.repeat(n / 5)}\ny`,
    ],
    ['breaks throughout before "aF"', (n: number) => `ABGB${'  \r\n'.repeat(n / 5)}aF §1`],
  ] as const)('%s', { timeout: 0 }, async (_shape, build) => {
    searchLegislation.mockResolvedValue(page('search-brkons-celex.json'));
    await expectLinearResolution(build, {}, 1_250);
  });

  it('repeated " i" words after the section, across the full 5k–320k span', {
    timeout: 0,
  }, async () => {
    searchLegislation.mockResolvedValue(page('search-brkons-celex.json'));
    await expectLinearResolution((n) => `ABGB §1${' i'.repeat(n / 2)}`, {});
  });
});

describe('risLookupCitation — content[] reads back RIS and caller text verbatim (#79)', () => {
  /**
   * The shared hostile metadata (every non-URL string and array element swapped for a
   * HOSTILE_TEXT shape, `overrides` laid on top — fields that set the nested values
   * (`norm_index`, `translation`) the fixture lacks), plus the document number struck through
   * and the organ inline-marked.
   */
  function hostileHit(
    hit: RisHit,
    offset: number,
    overrides: Record<string, unknown> = {},
  ): RisHit {
    return {
      ...hostileMetadata(hit, offset, overrides),
      documentNumber: `~~${hit.documentNumber}~~`,
      organ: HOSTILE_TEXT.inline,
    };
  }

  /**
   * Assert the format() text of a resolved lookup reads back, through a CommonMark parse, as
   * exactly the result's `structuredContent`: the found, kind, and resolution_note lines, the
   * authored "Resolved document" heading, the record block ({@link recordRead}), and the
   * alternatives_count trailer when there is one — every string verbatim in its own field's line,
   * no markup but the authored heading, bold labels, and links — and that the text links exactly
   * the record's URLs, in order. Returns the parsed text.
   */
  function expectReadBack(result: ToolResult): string {
    expect(result.isError).not.toBe(true);
    const structured = result.structuredContent as {
      alternatives_count?: number;
      kind: string;
      record: object;
      resolution_note: string;
    };
    const text = contentText(result);
    const read = readCommonMark(text);
    expect(read).toBe(
      `⟨strong⟩found⟨/strong⟩: true\n⟨strong⟩kind⟨/strong⟩: ${structured.kind}\n⟨strong⟩resolution_note⟨/strong⟩: ${structured.resolution_note}\n\n${RECORD_HEADING}${recordRead(structured.record)}${structured.alternatives_count === undefined ? '' : `\n\n⟨strong⟩alternatives_count⟨/strong⟩: ${structured.alternatives_count}`}`,
    );
    expect(linkDestinations(text)).toEqual(recordUrls(structured.record));
    return read;
  }

  it('reads back a resolved norm record: a multi-line title, every scalar, array element, and translation field', async () => {
    const base = page('search-brkons-celex.json');
    const hit = hostileHit(base.hits[0]!, 0, {
      source: HOSTILE_TEXT.blockMarkers,
      title: HOSTILE_TEXT.multiLineTitle,
    });
    searchLegislation.mockResolvedValue({ ...base, hits: [hit] });
    const result = await runToolContract(risLookupCitation, { citation: '§ 6 DSG' });
    const { record } = result.structuredContent as { record: Record<string, unknown> };
    // structuredContent relays the RIS strings as written.
    expect(record).toMatchObject({
      document_number: `~~${base.hits[0]!.documentNumber}~~`,
      title: HOSTILE_TEXT.multiLineTitle,
      translation: { source: HOSTILE_TEXT.blockMarkers },
    });
    const read = expectReadBack(result);
    expect(read).toContain(
      `⟨strong⟩document_number⟨/strong⟩: ~~${base.hits[0]!.documentNumber}~~\n`,
    );
    const urls = record.content_urls as Record<string, string>;
    expect(Object.keys(urls).length).toBeGreaterThan(0);
    for (const key of Object.keys(urls)) expect(read).toContain(`⟨a⟩${key}⟨/a⟩`);
    expect(linkDestinations(contentText(result))).toEqual(
      expect.arrayContaining(Object.values(urls)),
    );
  });

  it('reads back a resolved gazette record, its bare URL fields as links whose text is the URL', async () => {
    const base = page('search-bgblauth-celex.json');
    searchGazette.mockResolvedValue({ ...base, hits: [hostileHit(base.hits[0]!, 1)] });
    const result = await runToolContract(risLookupCitation, { citation: 'BGBl. I Nr. 8/2026' });
    const { record } = result.structuredContent as { record: Record<string, unknown> };
    expect(record.authentic_pdf_url).toMatch(WEB_URL);
    const read = expectReadBack(result);
    expect(read).toContain(
      `⟨strong⟩authentic_pdf_url⟨/strong⟩: ⟨a⟩${String(record.authentic_pdf_url)}⟨/a⟩`,
    );
    expect((record.celex_references as string[]).length).toBeGreaterThan(1);
  });

  it('reads back a resolved case-number record, its nested norm index and organ included', async () => {
    const base = page('search-vfgh.json');
    const hit = hostileHit(base.hits[0]!, 2, {
      abbreviation: HOSTILE_TEXT.pipeAndBackslash,
      caseNumbers: ['G 287/2022', HOSTILE_TEXT.inline],
      title: HOSTILE_TEXT.multiLineTitle,
    });
    searchCaseLaw.mockResolvedValue({ ...base, hits: [hit] });
    const result = await runToolContract(risLookupCitation, { citation: 'G 287/2022' });
    const { record } = result.structuredContent as { record: Record<string, unknown> };
    expect(record).toMatchObject({
      organ: HOSTILE_TEXT.inline,
      norm_index: {
        abbreviation: HOSTILE_TEXT.pipeAndBackslash,
        title: HOSTILE_TEXT.multiLineTitle,
      },
    });
    const read = expectReadBack(result);
    expect(read).toContain(
      `⟨strong⟩norm_index⟨/strong⟩: title ${HOSTILE_TEXT.multiLineTitle} · abbreviation ${HOSTILE_TEXT.pipeAndBackslash}`,
    );
    expect(read).toContain(`⟨strong⟩organ⟨/strong⟩: ${HOSTILE_TEXT.inline}\n`);
  });

  const MARKED = 'X *y* _z_ `c` ~~s~~ [a](b) <b>w</b> | \\';

  it('reads back a resolution note quoting the cited title', async () => {
    searchLegislation.mockResolvedValue(page('search-brkons-celex.json'));
    const result = await runToolContract(risLookupCitation, { citation: `${MARKED} §1` });
    const { resolution_note } = result.structuredContent as { resolution_note: string };
    expect(resolution_note).toContain(`title "${MARKED}"`);
    const read = expectReadBack(result);
    expect(read).toContain(`⟨strong⟩resolution_note⟨/strong⟩: ${resolution_note}\n`);
  });

  it.each([
    [`${MARKED} §1`, 'norm'],
    ['6. Geldwäscherichtlinie 2024/1640/EU Art1', 'norm'],
    ['<b>x</b> *42*/2020', 'unknown'],
    ['Art6 Abs1', 'norm'],
  ])('reads back the whole found: false text for "%s"', async (citation, kind) => {
    searchLegislation.mockResolvedValue(zeroHits());
    const result = await runToolContract(risLookupCitation, { citation });
    const { guidance } = result.structuredContent as { guidance: string };
    expect(readCommonMark(contentText(result))).toBe(
      `⟨strong⟩found⟨/strong⟩: false\n⟨strong⟩kind⟨/strong⟩: ${kind}\n\n${guidance}`,
    );
  });
});

describe('risLookupCitation — characterization before #175 (ordinal-led laws, keyword-led laws, abbreviation-first)', () => {
  it.each<[string, string, string | undefined, ('Paragraph' | 'Artikel') | undefined]>([
    ['1. COVID-19-JuBG', '1. COVID-19-JuBG', undefined, undefined],
    ['1. COVID-19-JuBG §1', '1. COVID-19-JuBG', '1', 'Paragraph'],
    ['§ 1 1. COVID-19-JuBG', '1. COVID-19-JuBG', '1', 'Paragraph'],
    ['2. ErwSchG', '2. ErwSchG', undefined, undefined],
    ['§ 1 2. ErwSchG', '2. ErwSchG', '1', 'Paragraph'],
    ['§ 254 ABGB idF 2. ErwSchG', 'ABGB', '254', 'Paragraph'],
    ['§ 2 1. Mai-Gesetz', '1. Mai-Gesetz', '2', 'Paragraph'],
    ['Art 4 7. ZPMRK', '7. ZPMRK', '4', 'Artikel'],
    [
      '§ 1 2. Waffengesetz-Durchführungsverordnung',
      '2. Waffengesetz-Durchführungsverordnung',
      '1',
      'Paragraph',
    ],
    ['§ 1 Erstes Rückstellungsgesetz', 'Erstes Rückstellungsgesetz', '1', 'Paragraph'],
    [
      '§ 1 Erstes Bundesrechtsbereinigungsgesetz',
      'Erstes Bundesrechtsbereinigungsgesetz',
      '1',
      'Paragraph',
    ],
    ['§ 1 Zweites COVID-19-Gesetz', 'Zweites COVID-19-Gesetz', '1', 'Paragraph'],
    ['§ 1 Drittes Rückstellungsgesetz', 'Drittes Rückstellungsgesetz', '1', 'Paragraph'],
    ['§ 1 Erste-Hilfe-Verordnung', 'Erste-Hilfe-Verordnung', '1', 'Paragraph'],
    ['§ 1 Zweite Tierhaltungsverordnung', 'Zweite Tierhaltungsverordnung', '1', 'Paragraph'],
    ['§ 3 LitG', 'LitG', '3', 'Paragraph'],
    ['§ 1 ZPO', 'ZPO', '1', 'Paragraph'],
    ['§ 1 ZVG', 'ZVG', '1', 'Paragraph'],
    ['§ 2 Z-Gesetz', 'Z-Gesetz', '2', 'Paragraph'],
    [
      '§ 30 Satzung der Sbg Gebietskrankenkasse',
      'Satzung der Sbg Gebietskrankenkasse',
      '30',
      'Paragraph',
    ],
    ['§ 1 Fallschirmverordnung', 'Fallschirmverordnung', '1', 'Paragraph'],
    ['§ 1 Alternativfinanzierungsgesetz', 'Alternativfinanzierungsgesetz', '1', 'Paragraph'],
    ['§ 1 AltFG', 'AltFG', '1', 'Paragraph'],
    ['§ 1 HS-QSG', 'HS-QSG', '1', 'Paragraph'],
    ['§ 1 TSG', 'TSG', '1', 'Paragraph'],
    ['SMG §28a Abs1 fünfter Fall', 'SMG', '28a', 'Paragraph'],
    ['PartG §2 Z5b', 'PartG', '2', 'Paragraph'],
    ['EStG 1988 §3 Abs1 Z14a', 'EStG 1988', '3', 'Paragraph'],
  ])('preserves %s as title "%s" (section %s)', async (citation, title, section, sectionType) => {
    searchLegislation.mockResolvedValue(zeroHits());
    const result = await runToolContract(risLookupCitation, {
      citation,
      in_force_as_of: '2026-12-22',
    });
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      title,
      ...(section !== undefined && { sectionFrom: section, sectionTo: section, sectionType }),
    });
    expect(result.structuredContent).toMatchObject({ found: false, kind: 'norm' });
    expectSameOnBothSurfaces(result);
  });

  it.each<[string, string, string, string]>([
    ['§ 2 Z 5a und 5b PartG', 'PartG', '2', 'Z 5a und 5b'],
    ['§ 3 Abs 1 Z 14a-14c EStG 1988', 'EStG 1988', '3', 'Abs 1 Z 14a-14c'],
  ])(
    'keeps existing lettered-Z list behavior for %s',
    async (citation, title, section, omitted) => {
      searchLegislation.mockResolvedValue(zeroHits());
      const result = await runToolContract(risLookupCitation, {
        citation,
        in_force_as_of: '2026-12-22',
      });
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
        title,
        sectionFrom: section,
        sectionTo: section,
      });
      expect(result.structuredContent).toMatchObject({
        found: false,
        kind: 'norm',
        guidance: expect.stringContaining(omitted),
      });
      expectSameOnBothSurfaces(result);
    },
  );
});

describe('risLookupCitation — lettered Z/Abs, ordinal/noun sub-provisions, Lit* narrowing, bare SectionOnly, EU offline, and . -chains (#175)', () => {
  const AS_OF = '2026-12-22';

  it.each<[string, string, string, string, string, 'Paragraph' | 'Artikel', string]>([
    [
      '§ 2 Z 5b PartG',
      '§ 2 PartG',
      'search-brkons-partg-section-2.json',
      'NOR40279744',
      'PartG',
      'Paragraph',
      '2',
    ],
    [
      '§ 3 Abs 1 Z 14a EStG 1988',
      '§ 3 EStG 1988',
      'search-brkons-estg-section-3.json',
      'NOR40275479',
      'EStG 1988',
      'Paragraph',
      '3',
    ],
    [
      '§ 28a Abs 1 fünfter Fall SMG',
      '§ 28a Abs 1 SMG',
      'search-brkons-smg-section-28a.json',
      'NOR40093185',
      'SMG',
      'Paragraph',
      '28a',
    ],
    [
      'Art 140 Abs 7 zweiter Satz B-VG',
      'Art 140 B-VG',
      'search-brkons-bvg-article-140.json',
      'NOR40152548',
      'B-VG',
      'Artikel',
      '140',
    ],
  ])(
    'resolves %s identically to %s against live capture %s in one RIS request',
    async (citation, plain, fixtureName, docNumber, title, sectionType, section) => {
      searchLegislation.mockResolvedValue(page(fixtureName));
      const actual = await runToolContract(risLookupCitation, {
        citation,
        in_force_as_of: AS_OF,
      });
      expect(searchLegislation).toHaveBeenCalledTimes(1);
      expect(searchLegislation.mock.calls[0]?.[0]).toEqual({
        application: 'BrKons',
        inForceAsOf: AS_OF,
        pageSize: 100,
        title,
        sectionFrom: section,
        sectionTo: section,
        sectionType,
      });
      expect(actual.structuredContent).toMatchObject({
        found: true,
        kind: 'norm',
        record: { document_number: docNumber },
      });
      expectSameOnBothSurfaces(actual);

      searchLegislation.mockClear();
      const reference = await runToolContract(risLookupCitation, {
        citation: plain,
        in_force_as_of: AS_OF,
      });
      expect(searchLegislation).toHaveBeenCalledTimes(1);
      expect(actual.structuredContent).toEqual(reference.structuredContent);
      expect(contentText(actual)).toBe(contentText(reference));
    },
  );

  it.each<[string, string, string, 'Paragraph' | 'Artikel']>([
    // Lettered Z, Abs, lit, and parenthesized Absatz variants.
    ['§ 2 Z. 5b PartG', 'PartG', '2', 'Paragraph'],
    ['§ 2 Z5b PartG', 'PartG', '2', 'Paragraph'],
    ['§ 2 Z 5aa PartG', 'PartG', '2', 'Paragraph'],
    ['§ 2 Abs 1a Z 5b PartG', 'PartG', '2', 'Paragraph'],
    ['§ 2 Abs. 1a Z. 5b PartG', 'PartG', '2', 'Paragraph'],
    ['§ 2 Abs 1aa PartG', 'PartG', '2', 'Paragraph'],
    ['§ 4 Abs 6 Z 2a FSG 1997', 'FSG 1997', '4', 'Paragraph'],
    ['§ 3 Abs 1 Z 14a lit aa EStG 1988', 'EStG 1988', '3', 'Paragraph'],
    ['§ 3 Abs 1 Z 14a lit. aa EStG 1988', 'EStG 1988', '3', 'Paragraph'],
    ['§ 3 Abs 1 Z 14a litaa EStG 1988', 'EStG 1988', '3', 'Paragraph'],
    ['§ 6 Lit. a DSG', 'DSG', '6', 'Paragraph'],
    ['§ 6 lit. A DSG', 'DSG', '6', 'Paragraph'],
    ['§ 6 z. 2 DSG', 'DSG', '6', 'Paragraph'],
    ['§ 6 Abs 1A DSG', 'DSG', '6', 'Paragraph'],
    ['§ 2 (1aa) DSG', 'DSG', '2', 'Paragraph'],
    ['§ 6 (1A) DSG', 'DSG', '6', 'Paragraph'],
    ['Art 6 (1A) B-VG', 'B-VG', '6', 'Artikel'],
    ['§ 6 (1AA) DSG', 'DSG', '6', 'Paragraph'],
    ['§ 6(1A) DSG', 'DSG', '6', 'Paragraph'],
    // Multi-word Lit* laws must not be clipped by LEADING_SUB_REFS.
    ['§ 3 LitG 2020', 'LitG 2020', '3', 'Paragraph'],
    ['§ 1 Literaturgesetz 2020', 'Literaturgesetz 2020', '1', 'Paragraph'],
    ['§ 1 Literaturgesetz des Bundes', 'Literaturgesetz des Bundes', '1', 'Paragraph'],
    // Ordinal words (erster-zwölfter, siebter/siebenter, ASCII fuenfter/zwoelfter, letzter,
    // vorletzter, feminine -e, inflected -en, capitalized) + Austrian court sub-provision nouns.
    ['§ 28a Abs 1 erster Fall SMG', 'SMG', '28a', 'Paragraph'],
    ['§ 28a Abs 1 zweiter Fall SMG', 'SMG', '28a', 'Paragraph'],
    ['§ 28a Abs 1 dritter Fall SMG', 'SMG', '28a', 'Paragraph'],
    ['§ 28a Abs 1 vierter Fall SMG', 'SMG', '28a', 'Paragraph'],
    ['§ 28a Abs 1 sechster Fall SMG', 'SMG', '28a', 'Paragraph'],
    ['§ 27 Abs 1 Z 1 siebter Fall SMG', 'SMG', '27', 'Paragraph'],
    ['§ 27 Abs 1 Z 1 siebenter Fall SMG', 'SMG', '27', 'Paragraph'],
    ['§ 28a Abs 1 achter Fall SMG', 'SMG', '28a', 'Paragraph'],
    ['§ 28a Abs 1 neunter Fall SMG', 'SMG', '28a', 'Paragraph'],
    ['§ 28a Abs 1 zehnter Fall SMG', 'SMG', '28a', 'Paragraph'],
    ['§ 28a Abs 1 elfter Fall SMG', 'SMG', '28a', 'Paragraph'],
    ['§ 28a Abs 1 zwölfter Fall SMG', 'SMG', '28a', 'Paragraph'],
    ['§ 28a Abs 1 fuenfter Fall SMG', 'SMG', '28a', 'Paragraph'],
    ['§ 28a Abs 1 zwoelfter Fall SMG', 'SMG', '28a', 'Paragraph'],
    ['§ 145 Abs 1 Z 1 vorletzter Fall StGB', 'StGB', '145', 'Paragraph'],
    ['§ 292 letzter Satz StPO', 'StPO', '292', 'Paragraph'],
    ['§ 35 Abs 2 zweiter Halbsatz StPO', 'StPO', '35', 'Paragraph'],
    ['§ 89 Abs 2b letzter Halbsatz StPO', 'StPO', '89', 'Paragraph'],
    ['§ 35 Abs 2 zweiter Satzteil StPO', 'StPO', '35', 'Paragraph'],
    ['§ 87 Abs 1 letzter Teilsatz StPO', 'StPO', '87', 'Paragraph'],
    ['§ 39a Abs 1 Z 4 zweite Alternative StGB', 'StGB', '39a', 'Paragraph'],
    ['§ 39a Abs 1 Z 4 erste Variante StGB', 'StGB', '39a', 'Paragraph'],
    ['Art 140 Abs 7 Erster Satz B-VG', 'B-VG', '140', 'Artikel'],
    ['§ 28a Abs 1 fünften Fall SMG', 'SMG', '28a', 'Paragraph'],
    ['§ 3 Abs 1 erster Teilstrich EStG 1988', 'EStG 1988', '3', 'Paragraph'],
    ['§ 3 Abs 1 erster Spiegelstrich EStG 1988', 'EStG 1988', '3', 'Paragraph'],
    ['§ 3 Abs 1 erster Gedankenstrich EStG 1988', 'EStG 1988', '3', 'Paragraph'],
    ['§ 3 Abs 1 erster Unterabsatz EStG 1988', 'EStG 1988', '3', 'Paragraph'],
    ['§ 1 Abs 1 erster HS ZPO', 'ZPO', '1', 'Paragraph'],
    ['§ 3 Abs 1 zweiter TS EStG 1988', 'EStG 1988', '3', 'Paragraph'],
    ['§ 3 Abs 1 erster UAbs EStG 1988', 'EStG 1988', '3', 'Paragraph'],
    // Numeric ordinals (spaced and compact, including 13.+).
    ['§ 28a Abs 1 5. Fall SMG', 'SMG', '28a', 'Paragraph'],
    ['§ 28a Abs 1 5.Fall SMG', 'SMG', '28a', 'Paragraph'],
    ['§ 43 Abs 2 2.Fall ZPO', 'ZPO', '43', 'Paragraph'],
    ['Art 140 Abs 7 2. Satz B-VG', 'B-VG', '140', 'Artikel'],
    ['§ 94 Abs 2 2.Satz ABGB', 'ABGB', '94', 'Paragraph'],
    ['§ 16 Abs 4 2. Halbsatz MRG', 'MRG', '16', 'Paragraph'],
    ['§ 16 Abs 4 2.Halbsatz MRG', 'MRG', '16', 'Paragraph'],
    ['§ 3 Abs 1 Z 14a 1. Teilstrich EStG 1988', 'EStG 1988', '3', 'Paragraph'],
    ['§ 3 Abs 1 13. Teilstrich EStG 1988', 'EStG 1988', '3', 'Paragraph'],
    ['§ 1 Abs 1 1. HS ZPO', 'ZPO', '1', 'Paragraph'],
    ['§ 1 Abs 1 1. HS. ZPO', 'ZPO', '1', 'Paragraph'],
    ['§ 3 Abs 1 2. TS EStG 1988', 'EStG 1988', '3', 'Paragraph'],
    ['§ 3 Abs 1 1. UAbs EStG 1988', 'EStG 1988', '3', 'Paragraph'],
    ['§ 3 Abs 1 1. UAbs. EStG 1988', 'EStG 1988', '3', 'Paragraph'],
    ['Art 3 Abs 1 lit a 5. Spiegelstrich Brüssel IIa-VO', 'Brüssel IIa-VO', '3', 'Artikel'],
    ['§ 3 Abs 1 1. Gedankenstrich EStG 1988', 'EStG 1988', '3', 'Paragraph'],
    ['§ 132 Abs 1 Satz1 6.Fall ArbVG', 'ArbVG', '132', 'Paragraph'],
    // Noun-first cardinals (spaced and compact).
    ['§ 281 Abs 1 Z 5 Fall 4 StPO', 'StPO', '281', 'Paragraph'],
    ['§ 31 Abs 1 Z 2 Fall1 IO', 'IO', '31', 'Paragraph'],
    ['§ 3 Abs 1 Unterabsatz 1 EStG 1988', 'EStG 1988', '3', 'Paragraph'],
    ['§ 97 Abs 1 Satz 2 AußStrG 2005', 'AußStrG 2005', '97', 'Paragraph'],
    ['§ 286 Abs 1 Satz2 StGB', 'StGB', '286', 'Paragraph'],
    ['§ 16 Abs 4 Halbsatz 2 MRG', 'MRG', '16', 'Paragraph'],
    ['§ 3 Abs 1 Teilstrich 1 EStG 1988', 'EStG 1988', '3', 'Paragraph'],
    ['§ 3 Abs 1 Spiegelstrich 5 EStG 1988', 'EStG 1988', '3', 'Paragraph'],
    ['§ 39a Abs 1 Z 4 Alternative 2 StGB', 'StGB', '39a', 'Paragraph'],
    ['§ 39a Abs 1 Variante 1 StGB', 'StGB', '39a', 'Paragraph'],
    ['§ 1 Abs 1 HS 1 ZPO', 'ZPO', '1', 'Paragraph'],
    ['§ 1 Abs 1 HS. 1 ZPO', 'ZPO', '1', 'Paragraph'],
    ['§ 3 Abs 1 TS 2 EStG 1988', 'EStG 1988', '3', 'Paragraph'],
    ['§ 3 Abs 1 UAbs 1 EStG 1988', 'EStG 1988', '3', 'Paragraph'],
    ['§ 3 Abs 1 UAbs. 1 EStG 1988', 'EStG 1988', '3', 'Paragraph'],
    // Law names carrying "und" after an ordinal sub-provision stay intact.
    ['§ 1 Abs 1 fünfter Fall Maß- und Eichgesetz', 'Maß- und Eichgesetz', '1', 'Paragraph'],
    [
      '§ 3 Abs 1 zweiter Satz Steuer- und Zollkoordination 2004',
      'Steuer- und Zollkoordination 2004',
      '3',
      'Paragraph',
    ],
  ])(
    'strips sub-provisions cleanly in %s → %s (%s %s)',
    async (citation, title, section, sectionType) => {
      searchLegislation.mockResolvedValue(zeroHits());
      const result = await runToolContract(risLookupCitation, {
        citation,
        in_force_as_of: AS_OF,
      });
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
        title,
        sectionFrom: section,
        sectionTo: section,
        sectionType,
      });
      expect(result.structuredContent).toMatchObject({ found: false, kind: 'norm' });
      expectSameOnBothSurfaces(result);
    },
  );

  it.each<[string, string, string, 'Paragraph' | 'Artikel', string]>([
    [
      '§ 28a Abs 1 zweiter und fünfter Fall SMG',
      'SMG',
      '28a',
      'Paragraph',
      'Abs 1 zweiter und fünfter Fall',
    ],
    [
      '§ 52 Abs 1 erster und zweiter Satz StPO',
      'StPO',
      '52',
      'Paragraph',
      'Abs 1 erster und zweiter Satz',
    ],
    ['§ 28a Abs 1 2. und 5. Fall SMG', 'SMG', '28a', 'Paragraph', 'Abs 1 2. und 5. Fall'],
    ['§ 28a Abs 1 1. bis 3. Fall SMG', 'SMG', '28a', 'Paragraph', 'Abs 1 1. bis 3. Fall'],
    ['§ 28a Abs 1 1., 2. und 5. Fall SMG', 'SMG', '28a', 'Paragraph', 'Abs 1 1., 2. und 5. Fall'],
    ['§ 28a Abs 1 2.-5. Fall SMG', 'SMG', '28a', 'Paragraph', 'Abs 1 2.-5. Fall'],
    [
      '§ 28a Abs 1 erster Fall und zweiter Fall SMG',
      'SMG',
      '28a',
      'Paragraph',
      'Abs 1 erster Fall und zweiter Fall',
    ],
    [
      '§§ 28a Abs 1 fünfter Fall und 28b SMG',
      'SMG',
      '28a',
      'Paragraph',
      'Abs 1 fünfter Fall und 28b',
    ],
    ['§ 2 Z 5a und 5aa PartG', 'PartG', '2', 'Paragraph', 'Z 5a und 5aa'],
    [
      '§ 3 Abs 1 Z 14a lit aa und bb EStG 1988',
      'EStG 1988',
      '3',
      'Paragraph',
      'Abs 1 Z 14a lit aa und bb',
    ],
    [
      '§ 1 Abs 1 zweiter und fünfter Fall Maß- und Eichgesetz',
      'Maß- und Eichgesetz',
      '1',
      'Paragraph',
      'Abs 1 zweiter und fünfter Fall',
    ],
    ['§ 28a Abs 1 fünfter Fall SMG iVm § 12 StGB', 'SMG', '28a', 'Paragraph', '§ 12 StGB'],
    ['§ 2 Z 5b PartG iVm § 3 PartG', 'PartG', '2', 'Paragraph', '§ 3 PartG'],
  ])(
    'handles coordinated list / iVm %s → %s and notes %s on both surfaces',
    async (citation, title, section, sectionType, detail) => {
      searchLegislation.mockResolvedValue(zeroHits());
      const result = await runToolContract(risLookupCitation, {
        citation,
        in_force_as_of: AS_OF,
      });
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
        title,
        sectionFrom: section,
        sectionTo: section,
        sectionType,
      });
      expect(result.structuredContent).toMatchObject({
        found: false,
        kind: 'norm',
        guidance: expect.stringContaining(detail),
      });
      expectSameOnBothSurfaces(result);
    },
  );

  it.each<[string, string[]]>([
    [
      '§ 28a Abs 1 fünfter Fall SMG idF BGBl I 2015/112',
      ['version the cite names was not applied'],
    ],
    [
      '§ 28a Abs 1 zweiter und fünfter Fall SMG idF BGBl I 2015/112',
      ['version the cite names was not applied', 'Abs 1 zweiter und fünfter Fall'],
    ],
  ])('retains version caveat alongside new sub-provisions in %s', async (citation, phrases) => {
    searchLegislation.mockResolvedValue(page('search-brkons-smg-section-28a.json'));
    const result = await runToolContract(risLookupCitation, {
      citation,
      in_force_as_of: AS_OF,
    });
    expect(searchLegislation).toHaveBeenCalledTimes(1);
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      title: 'SMG',
      sectionFrom: '28a',
      sectionTo: '28a',
      sectionType: 'Paragraph',
    });
    expect(result.structuredContent).toMatchObject({
      found: true,
      kind: 'norm',
      record: { document_number: 'NOR40093185' },
    });
    for (const phrase of phrases) {
      expect(result.structuredContent).toMatchObject({
        resolution_note: expect.stringContaining(phrase),
      });
    }
    expectSameOnBothSurfaces(result);
  });

  it.each<[string, string, string?]>([
    ['§ 2 Z 5b', '§ 2'],
    ['§ 2 Z 5aa', '§ 2'],
    ['§ 2 Abs 1aa', '§ 2'],
    ['§ 6 (1A)', '§ 6'],
    ['§ 28a Abs 1 fünfter Fall', '§ 28a'],
    ['§ 28a Abs 1 fünfter Fall.', '§ 28a', '§ 28a Abs 1 fünfter Fall'],
    ['Art 140 Abs 7 zweiter Satz', 'Art 140'],
    ['§ 1 2. Satz', '§ 1'],
    ['§ 1 2.Satz', '§ 1'],
    ['§ 1 2. Fall', '§ 1'],
    ['§ 1 2.Fall', '§ 1'],
    ['§ 1 2. Halbsatz', '§ 1'],
    ['§ 1 1. HS', '§ 1'],
    ['§ 1 1. UAbs', '§ 1'],
    ['§ 1 Fall 4', '§ 1'],
    ['§ 1 Unterabsatz 1', '§ 1'],
    ['§ 28a Abs 1 zweiter und fünfter Fall', '§ 28a'],
    ['§ 28a Abs 1 2. und 5. Fall', '§ 28a'],
    ['§ 28a Abs 1 1. bis 3. Fall', '§ 28a'],
    ['§ 28a Abs 1 erster Fall und zweiter Fall', '§ 28a'],
    ['§ 2 Z 5a und 5b', '§ 2'],
  ])(
    'answers bare section-only "%s" offline with 0 RIS requests on both surfaces',
    async (citation, provision, read = citation) => {
      const result = await runToolContract(risLookupCitation, {
        citation,
        in_force_as_of: AS_OF,
      });
      const guidance = `'${read}' names a provision, ${provision}, but no law, so nothing was searched. Add the law's abbreviation: '<abbr> ${provision}'. Formats: ris_list_reference topic citation_formats.`;
      expect(searchLegislation).not.toHaveBeenCalled();
      expect(result.structuredContent).toEqual({ found: false, kind: 'norm', guidance });
      expectSameOnBothSurfaces(result);
    },
  );

  it.each(['fünfter Fall', '2. Satz', 'Unterabsatz 1', 'Z 5b'])(
    'rejects standalone sub-provision "%s" offline as unreadable norm with 0 RIS requests',
    async (citation) => {
      const result = await runToolContract(risLookupCitation, { citation });
      expect(searchLegislation).not.toHaveBeenCalled();
      expect(result.structuredContent).toEqual({
        found: false,
        kind: 'norm',
        guidance: UNREADABLE_NORM(citation),
      });
      expectSameOnBothSurfaces(result);
    },
  );

  it.each<[string, string[]]>([
    ['Art 51 Abs 1 Satz 1 erster Satzteil GRC', ['GRC Art 51', 'CELEX 12016P/TXT']],
    ['Art 6 Abs 1 Unterabsatz 1 DSGVO', ['DSGVO Art 6', 'CELEX 32016R0679']],
    [
      'Art 6 Abs 1 erster und zweiter Unterabsatz DSGVO',
      ['DSGVO Art 6', 'CELEX 32016R0679', 'Abs 1 erster und zweiter Unterabsatz'],
    ],
    ['32016R0679 Art 6 Abs 1 Unterabsatz 1', ['Art 6 of CELEX 32016R0679']],
    [
      '32016R0679 Art 6 Abs 1 erster und zweiter Unterabsatz',
      ['Art 6 of CELEX 32016R0679', 'Abs 1 erster und zweiter Unterabsatz'],
    ],
  ])(
    'answers EU cite "%s" offline via EUR-Lex with 0 RIS requests on both surfaces',
    async (citation, expectedSubstrings) => {
      const result = await runToolContract(risLookupCitation, { citation });
      expect(searchLegislation).not.toHaveBeenCalled();
      expect(result.structuredContent).toMatchObject({ found: false, kind: 'norm' });
      for (const substring of expectedSubstrings) {
        expect(result.structuredContent).toMatchObject({
          guidance: expect.stringContaining(substring),
        });
      }
      expectSameOnBothSurfaces(result);
    },
  );

  it.each<[string, string, string, 'Paragraph' | 'Artikel', string]>([
    ['SMG §28a Abs1 5. Fall. SMG §28b', 'SMG', '28a', 'Paragraph', 'SMG §28b'],
    ['SMG §28a Abs1 5.Fall. SMG §28b', 'SMG', '28a', 'Paragraph', 'SMG §28b'],
    ['SMG §28a Abs1. 5. Fall. SMG §28b', 'SMG', '28a', 'Paragraph', 'SMG §28b'],
    ['SMG §28a Abs1 2. und 5. Fall. SMG §28b', 'SMG', '28a', 'Paragraph', 'SMG §28b'],
    ['B-VG Art140 Abs7 2. Halbsatz. B-VG Art144', 'B-VG', '140', 'Artikel', 'B-VG Art144'],
    ['B-VG Art140 Abs7 2.Halbsatz. B-VG Art144', 'B-VG', '140', 'Artikel', 'B-VG Art144'],
    ['StPO §35 Abs2 2. Satzteil. StPO §36', 'StPO', '35', 'Paragraph', 'StPO §36'],
    ['EStG §3 Abs1 2. Teilstrich. EStG §4', 'EStG', '3', 'Paragraph', 'EStG §4'],
    ['ZPO §1 Abs1 1. HS. ZPO §2', 'ZPO', '1', 'Paragraph', 'ZPO §2'],
    ['ZPO §1 Abs1 1. UAbs. ZPO §2', 'ZPO', '1', 'Paragraph', 'ZPO §2'],
    ['ZPO §1 Abs1 UAbs. 1. ZPO §2', 'ZPO', '1', 'Paragraph', 'ZPO §2'],
    ['EStG §3 Abs1 UAbs. 1. 1. COVID-19-JuBG §1', 'EStG', '3', 'Paragraph', '1. COVID-19-JuBG §1'],
    ['ZPO §1 Abs1 erster HS. 1. COVID-19-JuBG §1', 'ZPO', '1', 'Paragraph', '1. COVID-19-JuBG §1'],
    ['ZPO §1 Abs1 letzter HS. 2. ErwSchG §1', 'ZPO', '1', 'Paragraph', '2. ErwSchG §1'],
    [
      'EStG §3 Abs1 erster UAbs. 1. COVID-19-JuBG §1',
      'EStG',
      '3',
      'Paragraph',
      '1. COVID-19-JuBG §1',
    ],
    ['EStG §3 Abs1 zweiter TS. 2. ErwSchG §1', 'EStG', '3', 'Paragraph', '2. ErwSchG §1'],
    ['ZPO §1 Abs1 1.  HS. 1. COVID-19-JuBG §1', 'ZPO', '1', 'Paragraph', '1. COVID-19-JuBG §1'],
    [
      'ZPO §1 Abs1 1. und 2. HS. 1. COVID-19-JuBG §1',
      'ZPO',
      '1',
      'Paragraph',
      '1. COVID-19-JuBG §1',
    ],
    [
      'ZPO §1 Abs1 erster und zweiter HS. 1. COVID-19-JuBG §1',
      'ZPO',
      '1',
      'Paragraph',
      '1. COVID-19-JuBG §1',
    ],
    ['SMG §28a Abs1 2. und 5.  Fall. SMG §28b', 'SMG', '28a', 'Paragraph', 'SMG §28b'],
    ['DSG §1 Abs1 z. 2. DSG §2', 'DSG', '1', 'Paragraph', 'DSG §2'],
    ['ZPO §1 Abs1. erster Satz. ZPO §2', 'ZPO', '1', 'Paragraph', 'ZPO §2'],
    ['SMG §28a Abs1 fünfter Fall. SMG §28b', 'SMG', '28a', 'Paragraph', 'SMG §28b'],
    // Negative controls: laws whose names start with a noun or short form still split cleanly.
    ['ZPO §1. HS-QSG §2', 'ZPO', '1', 'Paragraph', 'HS-QSG §2'],
    ['ZPO §1. TSG §2', 'ZPO', '1', 'Paragraph', 'TSG §2'],
    ['ZPO §1. Fallschirmverordnung §2', 'ZPO', '1', 'Paragraph', 'Fallschirmverordnung §2'],
  ])(
    'splits ". "-joined chain "%s" after its sub-provision and names "%s"',
    async (citation, title, section, sectionType, other) => {
      searchLegislation.mockResolvedValue(zeroHits());
      const result = await runToolContract(risLookupCitation, {
        citation,
        in_force_as_of: AS_OF,
      });
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
        title,
        sectionFrom: section,
        sectionTo: section,
        sectionType,
      });
      expect(result.structuredContent).toMatchObject({
        found: false,
        kind: 'norm',
        guidance: expect.stringContaining(
          `The entry also cites ${other} — look it up as its own citation.`,
        ),
      });
      expectSameOnBothSurfaces(result);
    },
  );

  it.each<[string, string, string]>([
    ['§ 2 z 5b PartG', 'PartG', '2'],
    ['§ 2 z 5 PartG', 'PartG', '2'],
    ['§ 2 z 5a und 5b PartG', 'PartG', '2'],
    ['§§ 1 und 2 z 5b PartG', 'PartG', '1'],
    ['PartG § 2 z 5b', 'PartG', '2'],
    ['PartG § 2 z. 5b', 'PartG', '2'],
    // Negative controls: a real "z" section suffix without a following Ziffer stays joined.
    ['§ 2 z DSG', 'DSG', '2z'],
    ['PartG § 2 z', 'PartG', '2z'],
    ['PartG § 2z 5. Fall', 'PartG', '2z'],
    ['§ 2z 1. COVID-19-JuBG', '1. COVID-19-JuBG', '2z'],
  ])(
    'handles lowercase "z" Ziffer vs section suffix in "%s" -> %s § %s',
    async (citation, title, section) => {
      searchLegislation.mockResolvedValue(zeroHits());
      await runToolContract(risLookupCitation, {
        citation,
        in_force_as_of: AS_OF,
      });
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
        title,
        sectionFrom: section,
        sectionTo: section,
        sectionType: 'Paragraph',
      });
    },
  );

  it('resolves ". "-joined chain "SMG §28a Abs1 5. Fall. SMG §28b" in one RIS request on both surfaces', async () => {
    searchLegislation.mockResolvedValue(page('search-brkons-smg-section-28a.json'));
    const result = await runToolContract(risLookupCitation, {
      citation: 'SMG §28a Abs1 5. Fall. SMG §28b',
      in_force_as_of: AS_OF,
    });
    expect(searchLegislation).toHaveBeenCalledTimes(1);
    expect(result.structuredContent).toMatchObject({
      found: true,
      kind: 'norm',
      record: { document_number: 'NOR40093185' },
      resolution_note: expect.stringContaining(
        'The entry also cites SMG §28b — look it up as its own citation.',
      ),
    });
    expectSameOnBothSurfaces(result);
  });

  it('advertises the broadened sub-provisions on the tool and in citation_formats', () => {
    const norm = RIS_CITATION_FORMATS.find((format) => format.kind === 'norm')!;
    for (const surface of [risLookupCitation.description, norm.description]) {
      expect(surface).toContain('Halbsatz');
      expect(surface).toContain('Fall');
      expect(surface).toContain('UAbs');
      expect(surface).toContain('"(1)")');
    }
  });

  // Worst-case linear-time checks on all new/modified sub-provision regexes and scanners.
  it.each([
    [
      'repeated ordinal sub-provisions with no law',
      (n: number) => `§ 1 ${'fünfter Fall '.repeat(Math.floor(n / 13))}`,
    ],
    [
      'repeated numeric ordinal sub-provisions with no law',
      (n: number) => `§ 1 ${'5. Fall '.repeat(Math.floor(n / 8))}`,
    ],
    [
      'repeated lettered Z sub-provisions with no law',
      (n: number) => `§ 1 ${'Z 5aa '.repeat(Math.floor(n / 6))}`,
    ],
    [
      'repeated coordinated ordinals without a noun',
      (n: number) => `§ 1 ${'erster und zweiter '.repeat(Math.floor(n / 19))}DSG`,
    ],
    [
      'repeated chained ordinals without a noun',
      (n: number) => `§ 1 ${'erster und '.repeat(Math.floor(n / 11))}DSG`,
    ],
    [
      'repeated numeric coordinated ordinals without a noun',
      (n: number) => `§ 1 ${'2. und '.repeat(Math.floor(n / 7))}DSG`,
    ],
    [
      'repeated ". "-joined norms ending in "5. Fall"',
      (n: number) => 'SMG §28a Abs1 5. Fall. '.repeat(Math.floor(n / 23)),
    ],
    [
      'repeated ". "-joined norms ending in "1. HS"',
      (n: number) => 'ZPO §1 Abs1 1. HS. '.repeat(Math.floor(n / 19)),
    ],
    [
      'repeated ". "-joined norms ending in "erster HS. 1."',
      (n: number) => 'ZPO §1 Abs1 erster HS. 1. '.repeat(Math.floor(n / 26)),
    ],
    [
      'long whitespace run before dotted short noun followed by digit',
      (n: number) => `ZPO §1 Abs1 1.${' '.repeat(n)}HS. 1. COVID-19-JuBG §1`,
    ],
    [
      'one long line of ordinal sub-provisions ending in a break',
      (n: number) => `§ 1 ${'erster Fall '.repeat(Math.floor(n / 12))}\nSMG`,
    ],
    [
      'one long line of "§1 x" ending in a break',
      (n: number) => `${'§1 x'.repeat(Math.floor(n / 4))}\ny`,
    ],
    [
      'breaks throughout an ordinal citation',
      (n: number) => `§ 28a Abs 1${'  \r\n'.repeat(Math.floor(n / 4))}fünfter Fall SMG`,
    ],
    [
      'breaks throughout norms ending in "5. Fall"',
      (n: number) => 'SMG §28a Abs1 5.\r\nFall.  \r\n'.repeat(Math.floor(n / 25)),
    ],
  ] as const)('linear time (#175): %s', { timeout: 0 }, async (_shape, build) => {
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution(build, {}, 1_250);
  });

  it.each([
    ['a digit run before a numeric ordinal noun', (n: number) => `§ 1 ${'1'.repeat(n)}. Fall SMG`],
    ['a digit run in a noun-first cardinal', (n: number) => `§ 1 Fall ${'1'.repeat(n)} SMG`],
    [
      'repeated unclosed parentheses before an ordinal sub-provision',
      (n: number) => `§ 1 ${'('.repeat(n)}erster Fall SMG`,
    ],
  ])('linear time (#175, 5k–320k): %s', { timeout: 0 }, async (_shape, build) => {
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution(build, {});
  });
});

describe('risLookupCitation — a decomposed umlaut reads as the composed one (#177)', () => {
  const in_force_as_of = '2026-12-22';

  it.each<[string, string, string, string]>([
    ['§ 28a Abs 1 fünfter Fall SMG', 'search-brkons-smg-section-28a.json', 'SMG', 'NOR40093185'],
    [
      '§ 3 Ärztegesetz 1998',
      'search-brkons-aerztegesetz-1998-section-3.json',
      'Ärztegesetz 1998',
      'NOR40260657',
    ],
  ])('resolves %s in one request, spelled either way', async (citation, capture, title, number) => {
    const decomposed = citation.normalize('NFD');
    expect(decomposed).not.toBe(citation);
    searchLegislation.mockImplementation(async (params: { title: string }) =>
      params.title === title ? page(capture) : zeroHits(),
    );
    const composed = await runToolContract(risLookupCitation, { citation, in_force_as_of });
    searchLegislation.mockClear();
    const actual = await runToolContract(risLookupCitation, {
      citation: decomposed,
      in_force_as_of,
    });
    expect(searchLegislation).toHaveBeenCalledTimes(1);
    expect(actual.structuredContent).toMatchObject({
      found: true,
      kind: 'norm',
      record: { document_number: number },
    });
    expect(actual.structuredContent).toEqual(composed.structuredContent);
    expect(contentText(actual)).toBe(contentText(composed));
    expectSameOnBothSurfaces(actual);
  });

  // Every route and every answer that names the citation, which quotes the composed spelling.
  it.each<[string, Record<string, unknown>]>([
    ['LGBlNÖ Nr. 72/2016', {}],
    ['94/06/0004 B 2. März 1994', {}],
    ['Erwägungsgrund 47 DSGVO', {}],
    ['ZPO §1 Abs1 fünfter Satz. ÄrzteG §3', {}],
    ['§ 3, Zahnärztegesetz', {}],
    ['Geschäftsordnung?', {}],
    ['G 13/2025 (Führerscheinentzug)', { court: 'vfgh' }],
  ])('answers %j the same spelled either way', async (citation, args) => {
    const requests = () =>
      [searchLegislation, searchCaseLaw, searchGazette].map(({ mock }) =>
        mock.calls.map(([params]) => params),
      );
    for (const search of [searchLegislation, searchCaseLaw, searchGazette]) {
      search.mockResolvedValue(zeroHits());
    }
    const composed = await runToolContract(risLookupCitation, {
      citation,
      in_force_as_of,
      ...args,
    });
    const sent = structuredClone(requests());
    vi.clearAllMocks();
    const actual = await runToolContract(risLookupCitation, {
      citation: citation.normalize('NFD'),
      in_force_as_of,
      ...args,
    });
    expect(requests()).toEqual(sent);
    expect(actual.structuredContent).toEqual(composed.structuredContent);
    expect(contentText(actual)).toBe(contentText(composed));
  });

  it('leaves a symbol RIS indexes as distinct in the title it searches', async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    await runToolContract(risLookupCitation, { citation: '§ 3 \u2126-Verordnung', in_force_as_of });
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({ title: '\u2126-Verordnung' });
  });
});

describe('risLookupCitation — sub-provisions after "Abs1." and compact ranges between two (#178)', () => {
  const in_force_as_of = '2026-12-22';
  const miss = async (citation: string) => {
    searchLegislation.mockResolvedValue(zeroHits());
    return await runToolContract(risLookupCitation, { citation, in_force_as_of });
  };

  // [the first norm's sub-provisions, the norm after them]
  it.each<[string, string]>([
    // The number ending "Abs1." is no ordinal of the noun after it.
    ['Abs1. UAbs. 1', 'ZPO §2'],
    ['Abs. 1. UAbs. 1', 'ZPO §2'],
    ['Z 2. UAbs. 1', 'ZPO §2'],
    ['Satz 1. UAbs. 1', 'ZPO §2'],
    ['Abs1. HS. 2', 'ZPO §2'],
    ['Abs1. TS. 3', 'ZPO §2'],
    ['Abs1. UAbs. 1. Satz 2', 'ZPO §2'],
    ['Abs1. UAbs. 1', '1. COVID-19-JuBG §1'],
    // A coordinated list of ordinals after it is still part of the norm.
    ['Abs1. 2. und 5. Fall', 'ZPO §2'],
    ['Abs. 1. 2. und 5. Fall', 'ZPO §2'],
    ['Z 2. 1. bis 3. Satz', 'ZPO §2'],
    ['Satz 1. 2. und 3. Fall', 'ZPO §2'],
    ['Abs1. 1., 2. und 5. Fall', 'ZPO §2'],
    ['Abs1. 1., 2., 3. oder 4. Halbsatz', 'ZPO §2'],
    ['Abs1. 2.-5. Fall', 'ZPO §2'],
    ['Abs1. erster und zweiter Satz', 'ZPO §2'],
    ['Abs1. erster, zweiter und letzter Satz', 'ZPO §2'],
    ['Abs1. 1. und 2. HS', 'ZPO §2'],
    ['Abs1. 1. und 2. UAbs', 'ZPO §2'],
    ['Abs1. 2. und 5. Fall', '1. COVID-19-JuBG §1'],
    // A keyword sub-provision set off the same way, alone or joined.
    ['Abs1. Z 2', 'ZPO §2'],
    ['Abs1. lit. a', 'ZPO §2'],
    ['Abs1. und Z 2', 'ZPO §2'],
    // A range between two sub-provisions, dotted short forms included.
    ['Abs1 1. HS.-2. HS', 'ZPO §2'],
  ])('reads "ZPO §1 %s. %s" as two norms', async (subs, other) => {
    const result = await miss(`ZPO §1 ${subs}. ${other}`);
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      title: 'ZPO',
      sectionFrom: '1',
      sectionTo: '1',
      sectionType: 'Paragraph',
    });
    const { guidance } = result.structuredContent as { guidance: string };
    expect(guidance).toMatch(/The entry also cites [^—]+ — look it up as its own citation\.$/);
    expect(guidance).toContain(`The entry also cites ${other} — `);
    expectSameOnBothSurfaces(result);
  });

  it.each<[string, string[]]>([
    // An ordinal that opens a law still does, after a sub-provision noun or a number.
    ['ZPO §1 Abs1 1. UAbs. 1. COVID-19-JuBG §1', ['1. COVID-19-JuBG §1']],
    ['ZPO §1 Abs1. 1. COVID-19-JuBG §1', ['1. COVID-19-JuBG §1']],
    [
      'ZPO §1 Abs1. 1. COVID-19-JuBG §1. 2. COVID-19-JuBG §2',
      ['1. COVID-19-JuBG §1', '2. COVID-19-JuBG §2'],
    ],
    // So does a law whose name starts with a sub-provision noun.
    ['ZPO §1 Abs1. HS-QSG §2', ['HS-QSG §2']],
    ['ZPO §1 Abs1. Fall-Gesetz §2', ['Fall-Gesetz §2']],
    // Three norms, each with its own list.
    [
      'ZPO §1 Abs1. 2. und 5. Fall. ZPO §2 Abs1. UAbs. 1. ZPO §3',
      ['ZPO §2 Abs1. UAbs. 1', 'ZPO §3'],
    ],
    // Unchanged: a sub-provision right after the section number is no part of that norm.
    ['ZPO §179. Abs 2. ZPO §180', ['Abs 2. ZPO §180']],
  ])('splits %j into its norms', async (citation, others) => {
    const result = await miss(citation);
    const { guidance } = result.structuredContent as { guidance: string };
    const [, named = ''] = /The entry also cites (.+) — look (?:it|each)/u.exec(guidance) ?? [];
    expect(named.split(/, | and /u)).toEqual(others);
  });

  it.each<[string, string, string]>([
    ['§ 1 Abs 1 1. Fall-3. Fall DSG', 'DSG', 'Abs 1 1. Fall-3. Fall'],
    ['§ 1 Abs 1 1. Fall- 3. Fall DSG', 'DSG', 'Abs 1 1. Fall- 3. Fall'],
    ['§ 1 Abs 1 erster Fall-dritter Fall DSG', 'DSG', 'Abs 1 erster Fall-dritter Fall'],
    ['§ 1 Abs 1 1. HS-2. HS DSG', 'DSG', 'Abs 1 1. HS-2. HS'],
    ['§ 1 Abs 1 1. HS.-2. HS. DSG', 'DSG', 'Abs 1 1. HS.-2. HS.'],
    ['§ 1 Abs 1 1. UAbs-3. UAbs DSG', 'DSG', 'Abs 1 1. UAbs-3. UAbs'],
    ['§ 1 1. Satz-Abs 2 DSG', 'DSG', '1. Satz-Abs 2'],
    ['§ 1 1. Satz-lit. b DSG', 'DSG', '1. Satz-lit. b'],
    ['§ 1 1. Fall-3. Fall 1. COVID-19-JuBG', '1. COVID-19-JuBG', '1. Fall-3. Fall'],
  ])('reads the range in "%s" and names it as not resolved', async (citation, title, omitted) => {
    const result = await miss(citation);
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      title,
      sectionFrom: '1',
      sectionTo: '1',
    });
    expect(result.structuredContent).toMatchObject({
      guidance: expect.stringContaining(`The remainder was not resolved: ${omitted}.`),
    });
    expectSameOnBothSurfaces(result);
  });

  it.each([
    ['§ 1 HS-QSG', 'HS-QSG'],
    ['§ 1 Fall-Gesetz', 'Fall-Gesetz'],
    ['§ 1 1. Satz-Gesetz', '1. Satz-Gesetz'],
    ['§ 1 1. Fall-3-Gesetz', '1. Fall-3-Gesetz'],
  ])('keeps the hyphenated law name in "%s" whole', async (citation, title) => {
    await miss(citation);
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({ title, sectionFrom: '1' });
  });

  it('resolves a ". "-joined entry with a list after "Abs1." in one request', async () => {
    searchLegislation.mockResolvedValue(page('search-brkons-smg-section-28a.json'));
    const result = await runToolContract(risLookupCitation, {
      citation: 'SMG §28a Abs1. 2. und 5. Fall. SMG §28b',
      in_force_as_of,
    });
    expect(searchLegislation).toHaveBeenCalledTimes(1);
    expect(result.structuredContent).toMatchObject({
      found: true,
      record: { document_number: 'NOR40093185' },
      resolution_note: expect.stringContaining('The entry also cites SMG §28b — '),
    });
    expectSameOnBothSurfaces(result);
  });

  it.each([
    ['norms ending in a list', (n: number) => 'ZPO §1 Abs1. 2. und 5. Fall. '.repeat(n / 29)],
    ['norms ending in a dotted noun', (n: number) => 'ZPO §1 Abs1. UAbs. 1. '.repeat(n / 22)],
    [
      'a list of ordinals with no noun',
      (n: number) => `ZPO §1 Abs1. ${'1., '.repeat(n / 4)}ZPO §2`,
    ],
    ['word ordinals with no noun', (n: number) => `ZPO §1 Abs1. ${'erster, '.repeat(n / 8)}ZPO §2`],
    ['a list of ranges', (n: number) => `§ 1 ${'1. Fall-'.repeat(n / 8)}DSG`],
    ['a list of ranges between dotted nouns', (n: number) => `§ 1 ${'1. HS.-'.repeat(n / 7)}DSG`],
    ['a list of joiners', (n: number) => `ZPO §1 Abs1. ${'und '.repeat(n / 4)}ZPO §2`],
    ['one long line ending in a break', (n: number) => `${'ZPO §1 Abs1. 2. '.repeat(n / 16)}\nZPO`],
    [
      'breaks throughout',
      (n: number) => `ZPO §1 Abs1.${'  \r\n'.repeat(n / 4)}2. und 5. Fall. ZPO §2`,
    ],
  ])('linear time: %s', { timeout: 0 }, async (_shape, build) => {
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution(build, {}, 1_250);
  });

  it.each([
    [
      'a digit run before an ordinal list',
      (n: number) => `ZPO §1 Abs1. ${'1'.repeat(n)}. und 5. Fall. ZPO §2`,
    ],
    ['a digit run in a range', (n: number) => `§ 1 1. Fall-${'1'.repeat(n)}. Fall DSG`],
  ])('linear time (5k–320k): %s', { timeout: 0 }, async (_shape, build) => {
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution(build, {});
  });
});

describe('risLookupCitation — sub-provisions and provisions spelled out (#179)', () => {
  const in_force_as_of = '2026-12-22';
  const answer = async (citation: string) => {
    searchLegislation.mockReset();
    searchLegislation.mockResolvedValue(zeroHits());
    const result = await runToolContract(risLookupCitation, { citation, in_force_as_of });
    return { result, sent: searchLegislation.mock.calls.map(([params]) => params) };
  };

  // [spelled out, the short form that answers the same]
  it.each<[string, string]>([
    // The keywords, each in the spellings decisions use.
    ['§ 61 Absatz 2 FPG', '§ 61 Abs 2 FPG'],
    ['Art. 133 Absatz 4 B-VG', 'Art. 133 Abs 4 B-VG'],
    ['§ 1 Ziffer 1 DSG', '§ 1 Z 1 DSG'],
    ['§ 1 Ziff. 1 DSG', '§ 1 Z 1 DSG'],
    ['§ 1 Ziff 17a DSG', '§ 1 Z 17a DSG'],
    ['§ 1 Zif 1 DSG', '§ 1 Z 1 DSG'],
    ['§ 118 Abs. 1 Zi 2 BDG', '§ 118 Abs. 1 Z 2 BDG'],
    ['§ 1 litera a DSG', '§ 1 lit a DSG'],
    ['§ 1 Litera aa DSG', '§ 1 lit aa DSG'],
    ['§ 2 Z 16 lit. a sublit. aa BVergG 2006', '§ 2 Z 16 lit. a BVergG 2006'],
    ['§ 2 Z 16 lit a sublit bb BVergG 2006', '§ 2 Z 16 lit. a BVergG 2006'],
    ['§ 14 TP 5 GebG', '§ 14 GebG'],
    ['§ 14 Tarifpost 5 GebG', '§ 14 GebG'],
    ['§ 1 Nr. 6 DSG', '§ 1 DSG'],
    ['§ 1 Nummer 7 DSG', '§ 1 DSG'],
    ['§ 1 Buchst. e DSG', '§ 1 lit. e DSG'],
    ['§ 1 Buchstabe j DSG', '§ 1 lit. j DSG'],
    ['§ 6 letzter Absatz DSG', '§ 6 letzter Satz DSG'],
    ['§ 6 2. Absatz DSG', '§ 6 2. Satz DSG'],
    ['§ 6 absatz 1 ziffer 2 DSG', '§ 6 Abs 1 Z 2 DSG'],
    // Stacked, compact, and beside a parenthesized Absatz.
    ['§ 6 Absatz 1 Ziffer 2 litera a zweiter Satz DSG', '§ 6 Abs 1 Z 2 lit a zweiter Satz DSG'],
    ['§ 6 Absatz1 Ziffer2 DSG', '§ 6 Abs1 Z2 DSG'],
    ['§ 6 (1) Ziffer 2 DSG', '§ 6 (1) Z 2 DSG'],
    // Either order, and after the law.
    ['DSG §4Absatz1', 'DSG §4Abs1'],
    ['DSG § 4 Absatz 1 Ziffer 2', 'DSG § 4 Abs 1 Z 2'],
    ['DSG Paragraph 4 Absatz 1', 'DSG § 4 Abs 1'],
    ['B-VG Artikel 133, Absatz 4', 'B-VG Art 133 Abs 4'],
    // The § and Artikel keywords.
    ['Paragraph 6 DSG', '§ 6 DSG'],
    ['Paragraf 6 DSG', '§ 6 DSG'],
    ['paragraph 6 DSG', '§ 6 DSG'],
    ['Paragraph 6(1) DSG', '§ 6(1) DSG'],
    // RIS's spelled-out form: a comma after each part, "eins", and a spaced letter.
    ['Paragraph 61, Absatz 2, FPG', '§ 61 Abs 2 FPG'],
    ['Artikel 133, Absatz 4, B-VG', 'Art 133 Abs 4 B-VG'],
    ['Artikel 130, Absatz eins, Ziffer eins, B-VG', 'Art 130 Abs 1 Z 1 B-VG'],
    ['Paragraph eins, Absatz eins, DSG', '§ 1 Abs 1 DSG'],
    ['Artikel eins, B-VG', 'Art 1 B-VG'],
    ['Paragraph 7, IFG', '§ 7 IFG'],
    ['Paragraph 39, Absatz 2 a, AVG', '§ 39 Abs 2a AVG'],
    ['Paragraph 34, Absatz eins a, VwGG', '§ 34 Abs 1a VwGG'],
    ['Paragraph 52 a, Ziffer 10 a, StVO', '§ 52a Z 10a StVO'],
    ['Paragraph 28 a, Absatz eins, fünfter Fall SMG', '§ 28a Abs 1 fünfter Fall SMG'],
    ['Paragraph 7, Absatz 5, 3. Satz DSG', '§ 7 Abs 5 3. Satz DSG'],
    [
      'Paragraph 2, Ziffer 16, Litera a, Sub-Litera, a, a, BVergG 2006',
      '§ 2 Z 16 lit. a sublit. aa BVergG 2006',
    ],
    ['Paragraph 2, Absatz eins, 1. COVID-19-JuBG', '§ 2 Abs 1 1. COVID-19-JuBG'],
    ['Paragraph 1300, eins, Satz ABGB', '§ 1300 1. Satz ABGB'],
    [
      'Paragraph 118, Absatz eins,, Ziffer 2, 2, Halbsatz BDG 1979',
      '§ 118 Abs 1 Z 2 2. Halbsatz BDG 1979',
    ],
    ['Paragraph 8, Absatz eins, Ziffer 4, DSG 2000', '§ 8 Abs 1 Z 4 DSG 2000'],
    // The comma alone, on the short forms.
    ['§ 6, DSG', '§ 6 DSG'],
    ['§ 6 Abs 1, DSG', '§ 6 Abs 1 DSG'],
    ['§ 6 Abs. 1, Z 2, DSG', '§ 6 Abs. 1 Z 2 DSG'],
    // A sub-provision written on to the number before it.
    ['§ 44Abs. 1 BDG 1979', '§ 44 Abs. 1 BDG 1979'],
    ['§ 7Abs. 2 Z 2 DSG 2000', '§ 7 Abs. 2 Z 2 DSG 2000'],
    ['§ 6 Abs1Z2 DSG', '§ 6 Abs1 Z2 DSG'],
    ['§ 6Absatz 1 DSG', '§ 6 Abs 1 DSG'],
    // A provision with no law, and an EU act, are answered offline either way.
    ['Paragraph 61, Absatz 2', '§ 61 Abs 2'],
    ['Art 133 Absatz 4', 'Art 133 Abs 4'],
    ['Art. 6 Absatz 1 Buchstabe f DSGVO', 'Art. 6 Abs. 1 lit. f DSGVO'],
    ['Artikel 6, Absatz eins, Litera f, DSGVO', 'Art. 6 Abs. 1 lit. f DSGVO'],
    ['32016R0679 Artikel 6 Absatz 1', '32016R0679 Art 6 Abs 1'],
    // "and following", written on to the number or set off from it.
    ['Paragraphen 328 f, f, BVergG 2006', '§§ 328 ff BVergG 2006'],
    ['§§ 328ff BVergG 2006', '§§ 328 ff BVergG 2006'],
    ['§ 8ff BBG', '§ 8 ff BBG'],
    ['Paragraph 8 ff, BBG', '§ 8 ff BBG'],
    ['Paragraph 35 f, Absatz 2, DSG', '§ 35 f Abs 2 DSG'],
  ])('answers "%s" as it answers "%s"', async (spelled, short) => {
    const expected = await answer(short);
    const actual = await answer(spelled);
    expect(actual.sent).toEqual(expected.sent);
    // A provision without a law is quoted as typed; everything else reads the same.
    const requoted = (text: string) => text.replace(`'${spelled}'`, `'${short}'`);
    const { guidance, ...rest } = actual.result.structuredContent as { guidance: string };
    const { guidance: wanted, ...restWanted } = expected.result.structuredContent as {
      guidance: string;
    };
    expect(rest).toEqual(restWanted);
    expect(requoted(guidance)).toBe(wanted);
    expectSameOnBothSurfaces(actual.result);
  });

  it('resolves the spelled-out form in one request, as the short form does', async () => {
    searchLegislation.mockResolvedValue(page('search-brkons-smg-section-28a.json'));
    const short = await runToolContract(risLookupCitation, {
      citation: '§ 28a Abs 1 SMG',
      in_force_as_of,
    });
    searchLegislation.mockClear();
    const spelled = await runToolContract(risLookupCitation, {
      citation: 'Paragraph 28 a, Absatz eins, SMG',
      in_force_as_of,
    });
    expect(searchLegislation).toHaveBeenCalledTimes(1);
    expect(spelled.structuredContent).toMatchObject({
      found: true,
      record: { document_number: 'NOR40093185' },
    });
    expect(spelled.structuredContent).toEqual(short.structuredContent);
    expect(contentText(spelled)).toBe(contentText(short));
  });

  // [cite, title, section, the part named as not resolved]
  it.each<[string, string, string, string]>([
    ['§ 6 Absätze 1 und 2 DSG', 'DSG', '6', 'Absätze 1 und 2'],
    ['§ 6 Absatz eins bis 3 DSG', 'DSG', '6', 'Absatz 1 bis 3'],
    ['§ 6 Ziffern 1 bis 3 DSG', 'DSG', '6', 'Ziffern 1 bis 3'],
    ['§ 6 Ziffer 17a und 17b DSG', 'DSG', '6', 'Ziffer 17a und 17b'],
    ['§ 6 Buchstaben a bis e DSG', 'DSG', '6', 'Buchstaben a bis e'],
    ['Paragraph 6, Absatz eins, Litera a und b, DSG', 'DSG', '6', 'Absatz 1 Litera a und b'],
    ['Paragraph 2, Absatz 2, und 3 WVRG 2007', 'WVRG 2007', '2', 'Absatz 2 und 3'],
    ['Paragraph 6, Absatz eins, Absatz 2, DSG', 'DSG', '6', 'Absatz 1, Absatz 2'],
    [
      'Paragraph 6, Absatz eins, Ziffer 4, Ziffer 5, DSG',
      'DSG',
      '6',
      'Absatz 1 Ziffer 4, Ziffer 5',
    ],
    [
      'Paragraph 58, Absatz eins, Ziffer 4 und Absatz 3, AsylG 2005',
      'AsylG 2005',
      '58',
      'Absatz 1 Ziffer 4 und Absatz 3',
    ],
    ['Paragraph 6, Absatz 3, 11, Absatz 2, WVRG 2007', 'WVRG 2007', '6', 'Absatz 3, 11, Absatz 2'],
    ['§ 6 1. und 2. Absatz DSG', 'DSG', '6', '1. und 2. Absatz'],
    ['§ 6 1. Absatz-3. Absatz DSG', 'DSG', '6', '1. Absatz-3. Absatz'],
    ['Artikel 6, und 7, B-VG', 'B-VG', '6', 'und 7'],
    [
      'Paragraph 2, Absatz eins, in Verbindung mit , Paragraph eins, Absatz 3, AWG 2002',
      'AWG 2002',
      '2',
      'Absatz 1 in Verbindung mit § 1 Absatz 3',
    ],
    ['Paragraphen 5, 99, Absatz eins, b StVO', 'StVO', '5', ', 99 Absatz 1, b'],
    [
      'Artikel 6, in Verbindung mit Artikel 7, Absatz eins, B-VG',
      'B-VG',
      '6',
      'in Verbindung mit Artikel 7 Absatz 1',
    ],
    ['Paragraphen 6, 7, DSG', 'DSG', '6', ', 7'],
    // A range of letters after a comma, and a dotted short noun after a list of numbers.
    ['§ 2 lit. a, c-e DSG', 'DSG', '2', 'lit. a, c-e'],
    ['§ 2 Abs. 1 lit. a, b–d DSG', 'DSG', '2', 'Abs. 1 lit. a, b–d'],
    ['§ 6 Abs. 1 und 2, UAbs. 1 DSG', 'DSG', '6', 'Abs. 1 und 2 UAbs. 1'],
    ['§ 6 Abs. 1, 2, HS. 2 DSG', 'DSG', '6', 'Abs. 1, 2 HS. 2'],
  ])('reads the list in "%s"', async (citation, title, section, omitted) => {
    const { result, sent } = await answer(citation);
    expect(sent[0]).toMatchObject({ title, sectionFrom: section, sectionTo: section });
    expect(result.structuredContent).toMatchObject({
      guidance: expect.stringContaining(`The remainder was not resolved: ${omitted}.`),
    });
    expectSameOnBothSurfaces(result);
  });

  it.each<[string, string, string]>([
    ['ZPO § 1 Absatz 1. ZPO § 2', 'ZPO', 'ZPO § 2'],
    ['ZPO §1 Ziff. 1. ZPO §2', 'ZPO', 'ZPO §2'],
    ['ZPO §1 Buchst. a. ZPO §2', 'ZPO', 'ZPO §2'],
    ['ZPO §1 Nr. 1. 1. COVID-19-JuBG §1', 'ZPO', '1. COVID-19-JuBG §1'],
    ['ZPO §1 Absatz 1. letzter Absatz. ZPO §2', 'ZPO', 'ZPO §2'],
    ['ZPO Paragraph 1 Absatz 1. ZPO Paragraph 2', 'ZPO', 'ZPO § 2'],
    ['DSG § 1, Absatz 2, § 24', 'DSG', 'DSG § 24'],
  ])('splits "%s" into two norms', async (citation, title, other) => {
    const { result, sent } = await answer(citation);
    expect(sent[0]).toMatchObject({ title, sectionFrom: '1', sectionTo: '1' });
    expect(result.structuredContent).toMatchObject({
      guidance: expect.stringContaining(`The entry also cites ${other} — `),
    });
  });

  // A keyword with no number or letter after it is part of the law's name.
  it.each<[string, string, string?]>([
    ['§ 1 Absatzförderungsgesetz', 'Absatzförderungsgesetz', '1'],
    ['§ 1 Absatz DSG', 'Absatz DSG', '1'],
    ['§ 1 Zi-Gesetz', 'Zi-Gesetz', '1'],
    ['§ 1 Ziviltechnikergesetz 2019', 'Ziviltechnikergesetz 2019', '1'],
    ['§ 1 Ziffernverordnung', 'Ziffernverordnung', '1'],
    ['§ 1 Literaturgesetz 2020', 'Literaturgesetz 2020', '1'],
    ['§ 1 Buchstabengesetz', 'Buchstabengesetz', '1'],
    ['§ 1 Buchpreisbindungsgesetz', 'Buchpreisbindungsgesetz', '1'],
    ['§ 1 Nummernverordnung', 'Nummernverordnung', '1'],
    ['§ 1 TPG 2004', 'TPG 2004', '1'],
    ['§ 5 Tarifpostengesetz', 'Tarifpostengesetz', '5'],
    // Inside a title, either order.
    [
      'ADR - Beförderung von Cumylhydroperoxid der Klasse 5.2 Ziffer 10 § 1',
      'ADR - Beförderung von Cumylhydroperoxid der Klasse 5.2 Ziffer 10',
      '1',
    ],
    ['§ 1 Verordnung zu Absatz 2', 'Verordnung zu Absatz 2', '1'],
    ['Kundmachung Absatz 2 Ziffer 1', 'Kundmachung Absatz 2 Ziffer 1'],
  ])('keeps the name in "%s" whole', async (citation, title, section) => {
    const { sent } = await answer(citation);
    expect(sent[0]).toMatchObject({ title, ...(section && { sectionFrom: section }) });
  });

  it.each(['Absatz 2', 'Ziffer 10', 'litera a', 'letzter Absatz', 'Nummer 7'])(
    'answers a sub-provision with no provision, "%s", offline',
    async (citation) => {
      const { result, sent } = await answer(citation);
      expect(sent).toEqual([]);
      expect(result.structuredContent).toEqual({
        found: false,
        kind: 'norm',
        guidance: UNREADABLE_NORM(citation),
      });
    },
  );

  it.each([
    // Another law after a comma is not the law of the provision before it.
    'DSG §1, VStG',
    // A keyword with nothing to read, still.
    'DSG §4Absatz',
  ])('still cannot read "%s"', async (citation) => {
    const { result, sent } = await answer(citation);
    expect(sent).toEqual([]);
    expect(result.structuredContent).toMatchObject({ guidance: UNREADABLE_NORM(citation) });
  });

  it('advertises the spelled-out forms on the tool and in citation_formats', () => {
    const norm = RIS_CITATION_FORMATS.find((format) => format.kind === 'norm')!;
    for (const surface of [risLookupCitation.description, norm.description]) {
      expect(surface).toContain('Absatz');
      expect(surface).toContain('Ziffer');
      expect(surface).toContain('litera');
      expect(surface).toContain('"Paragraph 61, Absatz 2, FPG"');
    }
  });

  it.each([
    ['spelled-out parts', (n: number) => `§ 1 ${'Absatz eins, '.repeat(n / 13)}DSG`],
    ['alternating parts', (n: number) => `§ 1 ${'Absatz 1, Ziffer 1, '.repeat(n / 20)}DSG`],
    ['keywords with no number', (n: number) => `§ 1 ${'Absatz '.repeat(n / 7)}DSG`],
    ['letters after a keyword', (n: number) => `§ 1 Litera ${'a, '.repeat(n / 3)}DSG`],
    ['a list of numbers', (n: number) => `Paragraphen ${'1, '.repeat(n / 3)}DSG`],
    ['repeated Paragraph keywords', (n: number) => `${'Paragraph '.repeat(n / 10)}1 DSG`],
    ['provisions joined by "und"', (n: number) => `§ 1 ${'und Artikel eins '.repeat(n / 17)}DSG`],
    ['ordinals with no noun', (n: number) => `§ 1 ${'1., '.repeat(n / 4)}DSG`],
    ['commas alone', (n: number) => `§ 1 ${','.repeat(n)} DSG`],
    ['one long line ending in a break', (n: number) => `${'§1 Absatz 1, '.repeat(n / 13)}\nDSG`],
    ['breaks throughout', (n: number) => `Paragraph 1,${'  \r\n'.repeat(n / 4)}Absatz 2, DSG`],
  ])('linear time: %s', { timeout: 0 }, async (_shape, build) => {
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution(build, {}, 1_250);
  });

  it.each([
    ['a digit run after a keyword', (n: number) => `§ 1 Absatz ${'1'.repeat(n)}, DSG`],
    ['a digit run after Paragraph', (n: number) => `Paragraph ${'1'.repeat(n)}, DSG`],
  ])('linear time (5k–320k): %s', { timeout: 0 }, async (_shape, build) => {
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution(build, {});
  });
});

describe('risLookupCitation — words of the sentence a citation was copied from', () => {
  const in_force_as_of = '2026-12-22';
  const answer = async (citation: string) => {
    searchLegislation.mockReset();
    searchLegislation.mockResolvedValue(zeroHits());
    const result = await runToolContract(risLookupCitation, { citation, in_force_as_of });
    return { result, sent: searchLegislation.mock.calls.map(([params]) => params) };
  };

  // [as copied, the cite in it]
  it.each<[string, string]>([
    ['gemäß § 6 DSG', '§ 6 DSG'],
    ['Gemäß § 6 Abs. 1 DSG', '§ 6 DSG'],
    ['gem. § 6 DSG', '§ 6 DSG'],
    ['nach Art. 8 EMRK', 'Art. 8 EMRK'],
    ['im Sinne des § 6 DSG', '§ 6 DSG'],
    ['i.S.d. § 6 DSG', '§ 6 DSG'],
    ['iVm § 9 BFA-VG', '§ 9 BFA-VG'],
    ['in Verbindung mit § 9 BFA-VG', '§ 9 BFA-VG'],
    ['auf Grund der §§ 6 und 7 DSG', '§§ 6 und 7 DSG'],
    ['gemäß Paragraph 9, Absatz 2, BFA-VG', '§ 9 BFA-VG'],
    ['des Paragraphen 6 DSG', '§§ 6 DSG'],
    ['nach Artikel eins, B-VG', 'Art 1 B-VG'],
    ['gem § 6 DSG', '§ 6 DSG'],
    ['vergleiche Paragraph 6, Absatz eins, DSG', '§ 6 DSG'],
    ['Vgl. etwa § 6 DSG', '§ 6 DSG'],
    ['siehe insb. § 6 DSG', '§ 6 DSG'],
    ['durch Paragraph 6, Absatz eins, DSG', '§ 6 DSG'],
    ['unter § 6 DSG', '§ 6 DSG'],
    ['bei Paragraph 6, Absatz eins, DSG', '§ 6 DSG'],
    ['für die §§ 6 und 7 DSG', '§§ 6 und 7 DSG'],
    ['Über § 6 DSG', '§ 6 DSG'],
    ['hinsichtlich des § 6 DSG', '§ 6 DSG'],
    ['betreffend Art. 8 EMRK', 'Art. 8 EMRK'],
    ['bzw. § 6 DSG', '§ 6 DSG'],
    ['weder nach § 6 DSG', '§ 6 DSG'],
    ['im Hinblick auf Art. 8 EMRK', 'Art. 8 EMRK'],
  ])('reads "%s" as "%s"', async (copied, cite) => {
    const expected = await answer(cite);
    const actual = await answer(copied);
    expect(actual.sent).toEqual(expected.sent);
    expect(actual.result.structuredContent).toEqual(expected.result.structuredContent);
  });

  it.each([
    '§ 4, die',
    '§ 4 wegen',
    'Paragraph 4, nach',
    'des § 4 der',
    '§ 4, für',
    '§ 4 über die',
  ])('takes no such word for the law: "%s" is answered offline', async (citation) => {
    const { result, sent } = await answer(citation);
    expect(sent).toEqual([]);
    expect(result.structuredContent).toEqual({
      found: false,
      kind: 'norm',
      guidance: UNREADABLE_NORM(citation),
    });
  });

  it('names the provision when the words lead in one with no law', async () => {
    const { result, sent } = await answer('gemäß § 6 Abs. 1');
    expect(sent).toEqual([]);
    expect(result.structuredContent).toMatchObject({
      guidance: expect.stringContaining('names a provision, § 6, but no law'),
    });
  });

  // A law's name that opens with or holds such a word stays whole.
  it.each([
    ['Grundbuchsgesetz § 6', 'Grundbuchsgesetz'],
    ['Verordnung nach dem Tierschutzgesetz § 6', 'Verordnung nach dem Tierschutzgesetz'],
    ['§ 6 Verordnung zum DSG', 'Verordnung zum DSG'],
    ['§ 6 IM-G', 'IM-G'],
    ['GEM § 6', 'GEM'],
    ['AB § 6', 'AB'],
    ['Beitragsgesetz § 6', 'Beitragsgesetz'],
    ['§ 6 Bundesgesetz über die Presse', 'Bundesgesetz über die Presse'],
  ])('keeps the title of "%s"', async (citation, title) => {
    const { sent } = await answer(citation);
    expect(sent[0]).toMatchObject({ title, sectionFrom: '6' });
  });

  it.each<[string, (n: number) => string]>([
    ['words before a provision', (n) => `${'nach '.repeat(n / 5)}§ 1 DSG`],
    ['words with no provision after them', (n) => `${'nach '.repeat(n / 5)}DSG`],
    ['words after a provision', (n) => `§ 1, ${'nach '.repeat(n / 5)}x`],
  ])('linear time (5k–320k): %s', { timeout: 0 }, async (_shape, build) => {
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution(build, {});
  });
});

describe('risLookupCitation — a § cited with the Artikel it stands in', () => {
  const in_force_as_of = '2026-12-22';
  const resolve = (name: string, citation: string) =>
    resolveAgainst(searchLegislation, name, { citation, in_force_as_of });

  // RIS files DSG § 6 as "Art. 2 § 6".
  it.each([
    'Art. 2 § 6 DSG',
    'Art. 2, § 6 DSG',
    'Art 2 § 6 Abs 1 DSG',
    'Artikel 2, Paragraph 6, DSG',
    'Artikel 2, Paragraph 6, Absatz eins, DSG',
    'DSG Art2 §6',
    'DSG Art. 2 § 6 Abs. 1',
  ])('searches the § of "%s"', async (citation) => {
    const result = await resolve('search-brkons-dsg-section-6.json', citation);
    expect(searchLegislation.mock.calls.at(-1)![0]).toMatchObject({
      sectionFrom: '6',
      sectionType: 'Paragraph',
      title: 'DSG',
    });
    expect(result.record).toMatchObject({ section_label: 'Art. 2 § 6' });
    expect(result.resolution_note).not.toContain('not resolved');
    expect(result.resolution_note).not.toContain('RIS files');
  });

  // The GGG numbers its §§ from 1 in Art. 1, 5, and 18.
  it.each([
    ['Art. 1 § 1 GGG', 'NOR40144778'],
    ['Art. 5 § 1 GGG', 'NOR40144777'],
    ['Artikel 18, Paragraph eins, GGG', 'NOR40109629'],
    ['GGG Art5 §1', 'NOR40144777'],
    ['§ 1 GGG', 'NOR40144778'],
  ])('"%s" is %s', async (citation, expected) => {
    const result = await resolve('search-brkons-ggg-section-1.json', citation);
    expect(documentNumberOf(result)).toBe(expected);
  });

  it('says so when RIS files the § in another Artikel', async () => {
    const result = await resolve('search-brkons-dsg-section-6.json', 'Art. 3 § 6 DSG');
    expect(result.resolution_note).toContain(
      'The cite places § 6 in Art 3; RIS files the provision returned as "Art. 2 § 6".',
    );
  });

  it.each<[string, (n: number) => string]>([
    ['Artikel shape A', (n) => `Art. 2${' '.repeat(n)}DSG`],
    ['Artikel shape B', (n) => `Art. 2${' '.repeat(n / 2)},${' '.repeat(n / 2)}DSG`],
    ['Artikel shape C', (n) => `Art. 2${' \r\n'.repeat(n / 3)}§ 6 DSG`],
    ['Artikel shape D', (n) => `GGG${' '.repeat(n / 2)}Art1${' '.repeat(n / 2)}§26`],
    ['Artikel shape E', (n) => `GGG Art1${' '.repeat(n / 2)},${' '.repeat(n / 2)}x §26, Abs1`],
    ['Artikel shape F', (n) => `GGG ${'Art1 '.repeat(n / 5)}x §26, Abs1`],
    ['Artikel shape G', (n) => `GGG Art1${' '.repeat(n / 2)}iVm${' '.repeat(n / 2)}§26Abs1`],
  ])('linear time (5k–320k): %s', { timeout: 0 }, async (_shape, build) => {
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution(build, {});
  });

  it('keeps an Artikel that belongs to a title', async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    await runToolContract(risLookupCitation, { citation: 'Aufhebung des Art. 5 §3' });
    expect(searchLegislation.mock.calls.at(-1)![0]).toMatchObject({
      title: 'Aufhebung des Art. 5',
    });
  });

  // The Artikel is the provision cited, whatever provision comes after it.
  it.each([
    ['Art. 2 und § 6 DSG', 'DSG', '2'],
    ['Art. 2 u § 6 DSG', 'DSG', '2'],
    ['DSG Art2 iVm §6Abs1, Z2', 'DSG', '2'],
    ['B-VG Art10 Abs1lit. b iVm §3', 'B-VG', '10'],
    ['B-VG Art7 Abs1, StGB §2, Abs1', 'B-VG', '7'],
    ['Art 10 Abs 1, Z 2 B-VG idF 3. WÄG Art 2', 'B-VG', '10'],
  ])('searches the Artikel of "%s"', async (citation, title, section) => {
    searchLegislation.mockResolvedValue(zeroHits());
    await runToolContract(risLookupCitation, { citation, in_force_as_of });
    expect(searchLegislation.mock.calls.map(([params]) => params)).toEqual([
      expect.objectContaining({
        title,
        sectionFrom: section,
        sectionTo: section,
        sectionType: 'Artikel',
      }),
    ]);
  });
});

describe('risLookupCitation — outer/unmatched parentheses and trailing ")" on sub-provisions (#186)', () => {
  const in_force_as_of = '2026-12-22';

  it.each<[string, string, string, string]>([
    ['(§ 6 Abs 1 DSG)', '§ 6 Abs 1 DSG', 'search-brkons-dsg-section-6.json', 'NOR40195902'],
    ['((§ 6 DSG))', '§ 6 DSG', 'search-brkons-dsg-section-6.json', 'NOR40195902'],
    ['(§ 6 DSG).', '§ 6 DSG', 'search-brkons-dsg-section-6.json', 'NOR40195902'],
    ['(§ 6 DSG.)', '§ 6 DSG', 'search-brkons-dsg-section-6.json', 'NOR40195902'],
    ['§ 6 Abs 1 DSG)', '§ 6 Abs 1 DSG', 'search-brkons-dsg-section-6.json', 'NOR40195902'],
    ['(DSG §6(1))', 'DSG §6(1)', 'search-brkons-dsg-section-6.json', 'NOR40195902'],
    ['DSG §6(1))', 'DSG §6(1)', 'search-brkons-dsg-section-6.json', 'NOR40195902'],
    ['(DSG §1)', 'DSG §1', 'search-brkons-dsg-section-1.json', 'NOR40139563'],
    ['(DSG §1', 'DSG §1', 'search-brkons-dsg-section-1.json', 'NOR40139563'],
    ['(ABGB)', 'ABGB', 'search-brkons-abgb-section-879.json', 'NOR12018602'],
  ])(
    'resolves wrapped/unmatched norm "%s" identically to "%s"',
    async (wrapped, plain, fx, doc) => {
      searchLegislation.mockResolvedValue(page(fx));
      const expected = await runToolContract(risLookupCitation, {
        citation: plain,
        in_force_as_of,
      });
      searchLegislation.mockClear();
      const actual = await runToolContract(risLookupCitation, {
        citation: wrapped,
        in_force_as_of,
      });
      expect(searchLegislation).toHaveBeenCalledTimes(1);
      expect(actual.structuredContent).toEqual(expected.structuredContent);
      expect(actual.structuredContent).toMatchObject({
        found: true,
        kind: 'norm',
        record: { document_number: doc },
      });
      expectSameOnBothSurfaces(actual);
    },
  );

  it('resolves parenthesized consolidated ELI as norm (never gazette)', async () => {
    searchLegislation.mockResolvedValue(page('search-brkons-nor12029618.json'));
    const plain = await runToolContract(risLookupCitation, {
      citation: 'https://www.ris.bka.gv.at/eli/bgbl/1974/60/P75/NOR12029618',
    });
    searchLegislation.mockClear();
    searchGazette.mockClear();
    const wrapped = await runToolContract(risLookupCitation, {
      citation: '(https://www.ris.bka.gv.at/eli/bgbl/1974/60/P75/NOR12029618)',
    });
    expect(searchGazette).not.toHaveBeenCalled();
    expect(searchLegislation).toHaveBeenCalledTimes(1);
    expect(wrapped.structuredContent).toEqual(plain.structuredContent);
    expect(wrapped.structuredContent).toMatchObject({
      found: true,
      kind: 'norm',
      record: { document_number: 'NOR12029618' },
    });
    expectSameOnBothSurfaces(wrapped);
  });

  it('resolves wrapped ELI with closing punctuation or unmatched paren', async () => {
    searchLegislation.mockResolvedValue(page('search-brkons-nor12029618.json'));
    for (const citation of [
      '(https://www.ris.bka.gv.at/eli/bgbl/1974/60/P75/NOR12029618).',
      '((https://www.ris.bka.gv.at/eli/bgbl/1974/60/P75/NOR12029618))',
      '(https://www.ris.bka.gv.at/eli/bgbl/1974/60/P75/NOR12029618',
    ]) {
      searchLegislation.mockClear();
      const result = await runToolContract(risLookupCitation, { citation });
      expect(searchLegislation).toHaveBeenCalledTimes(1);
      expect(result.structuredContent).toMatchObject({
        found: true,
        kind: 'norm',
        record: { document_number: 'NOR12029618' },
      });
    }
  });

  it.each<[string, string]>([
    ['(Art. 6 DSGVO)', 'Art. 6 DSGVO'],
    ['((EU) 2016/679)', '(EU) 2016/679'],
    ['Art. 6 Abs. 1 lit. a) DSGVO', 'Art. 6 Abs. 1 lit. a DSGVO'],
    ['Art. 6 Abs. 1 Buchst. a) DSGVO', 'Art. 6 Abs. 1 lit. a DSGVO'],
    ['(Art. 6 Abs. 1 lit. a) DSGVO)', 'Art. 6 Abs. 1 lit. a DSGVO'],
  ])('answers wrapped/trailing-")" EU act "%s" offline (0 RIS calls)', async (citation, plain) => {
    const expected = await runToolContract(risLookupCitation, { citation: plain });
    const actual = await runToolContract(risLookupCitation, { citation });
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(actual.structuredContent).toEqual(expected.structuredContent);
    expect(actual.structuredContent).toMatchObject({
      found: false,
      kind: 'norm',
      guidance: expect.stringContaining('EUR-Lex'),
    });
    expectSameOnBothSurfaces(actual);
  });

  it.each<[string, string, string]>([
    ['(RS0022961)', 'RS0022961', 'search-justiz-rs0022961.json'],
    ['((RS0022961))', 'RS0022961', 'search-justiz-rs0022961.json'],
    ['(RS0022961', 'RS0022961', 'search-justiz-rs0022961.json'],
    ['RS0022961)', 'RS0022961', 'search-justiz-rs0022961.json'],
    ['(RIS-Justiz RS0022961 [T3])', 'RIS-Justiz RS0022961 [T3]', 'search-justiz-rs0022961.json'],
    [
      '(ECLI:AT:VFGH:2026:G13.2025)',
      'ECLI:AT:VFGH:2026:G13.2025',
      'search-ecli-vfgh-g13-2025.json',
    ],
    ['(G 13/2025)', 'G 13/2025', 'search-vfgh-g13-2025-both.json'],
    ['(W213 2337298-1)', 'W213 2337298-1', 'search-bvwg-w213-2337298-1.json'],
    [
      '(VwGH 27.6.2022, Ra 2021/03/0328)',
      'VwGH 27.6.2022, Ra 2021/03/0328',
      'search-vwgh-ra-2025-07-0289-both.json',
    ],
    [
      '(OGH 6 Ob 236/23h (22.1.2022))',
      'OGH 6 Ob 236/23h (22.1.2022)',
      'search-justiz-6ob236-23h-both.json',
    ],
    [
      'OGH 6 Ob 236/23h (22.1.2022))',
      'OGH 6 Ob 236/23h (22.1.2022)',
      'search-justiz-6ob236-23h-both.json',
    ],
    ['(VfSlg 19.632/2012)', 'VfSlg 19.632/2012', 'search-vfgh-vfslg-19632-both.json'],
    ['(VwSlg 18.000 A/2010)', 'VwSlg 18.000 A/2010', 'search-vwgh-vwslg-18000-a.json'],
  ])(
    'resolves wrapped/unmatched case-law/collection "%s" identically to "%s"',
    async (wrapped, plain, fx) => {
      searchCaseLaw.mockResolvedValue(page(fx));
      const expected = await runToolContract(risLookupCitation, { citation: plain });
      const expectedCalls = searchCaseLaw.mock.calls.map(([p]) => p);
      searchCaseLaw.mockClear();
      const actual = await runToolContract(risLookupCitation, { citation: wrapped });
      expect(searchCaseLaw.mock.calls.map(([p]) => p)).toEqual(expectedCalls);
      expect(actual.structuredContent).toEqual(expected.structuredContent);
      expectSameOnBothSurfaces(actual);
    },
  );

  it('resolves wrapped gazette "(BGBl. I Nr. 165/1999)" identically to unwrapped', async () => {
    searchGazette.mockResolvedValue(page('search-bgblpdf-165-1999-part1.json'));
    const expected = await runToolContract(risLookupCitation, { citation: 'BGBl. I Nr. 165/1999' });
    searchGazette.mockClear();
    const actual = await runToolContract(risLookupCitation, { citation: '(BGBl. I Nr. 165/1999)' });
    expect(actual.structuredContent).toEqual(expected.structuredContent);
    expectSameOnBothSurfaces(actual);
  });

  it.each<[string, string, string, string, string]>([
    ['§ 2 Z 1 lit a) GGG', 'GGG', '2', 'search-brkons-ggg-section-2.json', 'NOR40279819'],
    ['(§ 2 Z 1 lit a) GGG)', 'GGG', '2', 'search-brkons-ggg-section-2.json', 'NOR40279819'],
    ['§ 2 Z 1) GGG', 'GGG', '2', 'search-brkons-ggg-section-2.json', 'NOR40279819'],
    ['§ 6 Abs 1) DSG', 'DSG', '6', 'search-brkons-dsg-section-6.json', 'NOR40195902'],
    ['(§ 6 Abs 1) DSG)', 'DSG', '6', 'search-brkons-dsg-section-6.json', 'NOR40195902'],
  ])('drops trailing ")" on sub-provisions in "%s"', async (citation, title, section, fx, doc) => {
    searchLegislation.mockResolvedValue(page(fx));
    const result = await runToolContract(risLookupCitation, { citation, in_force_as_of });
    expect(searchLegislation).toHaveBeenCalledTimes(1);
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      title,
      sectionFrom: section,
      sectionTo: section,
    });
    expect(result.structuredContent).toMatchObject({
      found: true,
      record: { document_number: doc },
    });
    expectSameOnBothSurfaces(result);
  });

  it('drops stacked lit. a) sublit. aa) before BVergG 2018 and keeps . -chains intact', async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    await runToolContract(risLookupCitation, {
      citation: '§ 2 Z 16 lit. a) sublit. aa) BVergG 2018',
      in_force_as_of,
    });
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      title: 'BVergG 2018',
      sectionFrom: '2',
      sectionTo: '2',
    });

    searchLegislation.mockClear();
    searchLegislation.mockResolvedValue(page('search-brkons-ggg-section-2.json'));
    const chain = await runToolContract(risLookupCitation, {
      citation: 'GGG §2 Z1 lit a). GGG §3',
      in_force_as_of,
    });
    expect(chain.structuredContent).toMatchObject({
      found: true,
      record: { document_number: 'NOR40279819' },
      resolution_note: expect.stringContaining('The entry also cites GGG §3'),
    });
    expectSameOnBothSurfaces(chain);
  });

  it('preserves negative controls: balanced inner parens, two-group parens, and bare a)', async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    await runToolContract(risLookupCitation, {
      citation: '(§ 6 DSG) und (§ 7 DSG)',
      in_force_as_of,
    });
    // Outer "(" closes at index 8 (before end), so outer parens are not unwrapped.
    expect(searchLegislation.mock.calls[0]?.[0]?.title).toContain('und (§ 7 DSG)');

    searchLegislation.mockClear();
    await runToolContract(risLookupCitation, { citation: '§ 2 a) GGG', in_force_as_of });
    expect(searchLegislation.mock.calls[0]?.[0]?.title).toBe('a) GGG');

    searchLegislation.mockClear();
    await runToolContract(risLookupCitation, {
      citation: 'AufenthaltsG (NAG) § 1',
      in_force_as_of,
    });
    expect(searchLegislation.mock.calls[0]?.[0]?.title).toBe('AufenthaltsG (NAG)');
  });

  it.each<[string, (n: number) => string]>([
    ['nested outer parens', (n) => `${'('.repeat(n / 2)}§ 6 DSG${')'.repeat(n / 2)}`],
    ['unclosed openers', (n) => `${'('.repeat(n)}§ 6 DSG`],
    ['unmatched closers', (n) => `§ 6 DSG${')'.repeat(n)}`],
    ['repeated trailing-paren sub-provisions', (n) => `§ 2 ${'lit. a) '.repeat(n / 8)}GGG`],
    [
      'one unclosed opener before repeated trailing-paren sub-provisions',
      (n) => `(${'lit. a) '.repeat(n / 8)}DSG`,
    ],
    [
      'wrapped repeated trailing-paren numbered sub-provisions',
      (n) => `(§ 2 ${'Z 1) '.repeat(n / 5)}GGG)`,
    ],
    ['one long line ending in a break inside parens', (n) => `(${'§1 x'.repeat(n / 4)}\ny)`],
    ['breaks throughout inside parens', (n) => `(${'  \r\n'.repeat(n / 4)}§ 6 DSG)`],
  ])('linear time (#186): %s', { timeout: 0 }, async (_shape, build) => {
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution(build, {}, 1_250);
  });

  it.each<[string, (n: number) => string]>([
    ['nested parens around digit run', (n) => `(${'1'.repeat(n)})`],
    ['unmatched closers after dots', (n) => `${'.'.repeat(n / 2)}${')'.repeat(n / 2)}`],
    ['unclosed openers before dots', (n) => `${'('.repeat(n / 2)}${'.'.repeat(n / 2)}`],
  ])('linear time (5k–320k, #186): %s', { timeout: 0 }, async (_shape, build) => {
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution(build, {});
  });
});

describe('risLookupCitation — lead-in prepositions, definite articles, and genitive law titles (#184)', () => {
  const in_force_as_of = '2026-12-22';

  it.each<[string, string, string, string, string]>([
    ['§ 879 des ABGB', 'ABGB', '879', 'search-brkons-abgb-section-879.json', 'NOR12018602'],
    ['§ 13 Abs 3 des AVG', 'AVG', '13', 'search-brkons-avg-section-13.json', 'NOR40280794'],
    ['§ 7 der MSV', 'MSV', '7', 'search-brkons-msv-section-7.json', 'NOR40270661'],
    ['gemäß DSG § 6', 'DSG', '6', 'search-brkons-dsg-section-6.json', 'NOR40195902'],
    ['nach ABGB § 879', 'ABGB', '879', 'search-brkons-abgb-section-879.json', 'NOR12018602'],
    ['iSd DSG § 6', 'DSG', '6', 'search-brkons-dsg-section-6.json', 'NOR40195902'],
    ['iVm DSG § 6', 'DSG', '6', 'search-brkons-dsg-section-6.json', 'NOR40195902'],
    ['vgl. DSG § 6', 'DSG', '6', 'search-brkons-dsg-section-6.json', 'NOR40195902'],
    ['im Sinne des DSG § 6', 'DSG', '6', 'search-brkons-dsg-section-6.json', 'NOR40195902'],
    ['des ABGB § 879', 'ABGB', '879', 'search-brkons-abgb-section-879.json', 'NOR12018602'],
    ['§§ 6 und 7 des DSG', 'DSG', '6', 'search-brkons-dsg-section-6.json', 'NOR40195902'],
    ['§ 6 Abs 1 des DSG', 'DSG', '6', 'search-brkons-dsg-section-6.json', 'NOR40195902'],
    ['(gemäß DSG § 6)', 'DSG', '6', 'search-brkons-dsg-section-6.json', 'NOR40195902'],
  ])('resolves "%s" in 1 request as %s § %s → %s', async (citation, title, section, fx, doc) => {
    searchLegislation.mockResolvedValue(page(fx));
    const result = await runToolContract(risLookupCitation, { citation, in_force_as_of });
    expect(searchLegislation).toHaveBeenCalledTimes(1);
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      title,
      sectionFrom: section,
      sectionTo: section,
    });
    expect(result.structuredContent).toMatchObject({
      found: true,
      record: { document_number: doc },
    });
    expectSameOnBothSurfaces(result);
  });

  it.each([
    'Art. 6 Abs. 1 der DSGVO',
    'gemäß DSGVO Art. 6',
    'Art. 1 des EG-Vertrages',
    'ErwGr 47 der DSGVO',
  ])('routes EU act "%s" offline to EUR-Lex (0 RIS requests)', async (citation) => {
    const result = await runToolContract(risLookupCitation, { citation });
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(result.structuredContent).toMatchObject({
      found: false,
      kind: 'norm',
      guidance: expect.stringContaining('EUR-Lex'),
    });
    expectSameOnBothSurfaces(result);
  });

  it.each<[string, string, string, 'Artikel' | 'Paragraph', string, string]>([
    [
      'Art. 130 Abs. 1 Z 1 des Bundes-Verfassungsgesetzes',
      'Bundes-Verfassungsgesetz',
      '130',
      'Artikel',
      'search-brkons-bvg-article-130.json',
      'NOR40211956',
    ],
    [
      'Art. 130 Abs. 1 Z 1 Bundes-Verfassungsgesetzes',
      'Bundes-Verfassungsgesetz',
      '130',
      'Artikel',
      'search-brkons-bvg-article-130.json',
      'NOR40211956',
    ],
    [
      '§ 6 des Datenschutzgesetzes',
      'Datenschutzgesetz',
      '6',
      'Paragraph',
      'search-brkons-dsg-section-6.json',
      'NOR40195902',
    ],
    [
      '§ 6 Datenschutzgesetzes',
      'Datenschutzgesetz',
      '6',
      'Paragraph',
      'search-brkons-dsg-section-6.json',
      'NOR40195902',
    ],
    [
      '§ 1 des Strafgesetzbuches',
      'Strafgesetzbuch',
      '1',
      'Paragraph',
      'search-brkons-stgb-section-1.json',
      'NOR12029542',
    ],
    [
      '§ 1 Strafgesetzbuches',
      'Strafgesetzbuch',
      '1',
      'Paragraph',
      'search-brkons-stgb-section-1.json',
      'NOR12029542',
    ],
    [
      '§ 1 des Strafgesetzbuchs',
      'Strafgesetzbuch',
      '1',
      'Paragraph',
      'search-brkons-stgb-section-1.json',
      'NOR12029542',
    ],
    [
      '§ 1 des Unternehmensgesetzbuches',
      'Unternehmensgesetzbuch',
      '1',
      'Paragraph',
      'search-brkons-ugb-section-1.json',
      'NOR40069773',
    ],
    [
      '§ 3 des Einkommensteuergesetzes 1988',
      'Einkommensteuergesetz 1988',
      '3',
      'Paragraph',
      'search-brkons-estg-section-3.json',
      'NOR40275479',
    ],
    [
      '(§ 6 des Datenschutzgesetzes)',
      'Datenschutzgesetz',
      '6',
      'Paragraph',
      'search-brkons-dsg-section-6.json',
      'NOR40195902',
    ],
  ])(
    'normalizes genitive "%s" BEFORE searching → "%s" (%s)',
    async (citation, title, section, sectionType, fx, doc) => {
      searchLegislation.mockResolvedValue(page(fx));
      const result = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect(searchLegislation).toHaveBeenCalledTimes(1);
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
        title,
        sectionFrom: section,
        sectionTo: section,
        sectionType,
      });
      expect(result.structuredContent).toMatchObject({
        found: true,
        record: { document_number: doc },
      });
      expectSameOnBothSurfaces(result);
    },
  );

  it.each<[string, string, string, string?]>([
    ['Art. 1 des Bundes-Verfassungsgesetzes', 'Bundes-Verfassungsgesetz', '1'],
    ['Art. 1 Bundes-Verfassungsgesetzes', 'Bundes-Verfassungsgesetz', '1'],
    [
      '§ 1 des Staatsbürgerschafts-Übergangsrechts 1985',
      'Staatsbürgerschafts-Übergangsrecht 1985',
      '1',
    ],
    [
      '§ 1 des Statuts der Landeshauptstadt Graz',
      'Statut der Landeshauptstadt Graz',
      '1',
      'steiermark',
    ],
    ['§ 1 des Immissionsschutzgesetzes – Luft', 'Immissionsschutzgesetz – Luft', '1'],
  ])('sends nominative title for "%s" → "%s"', async (citation, title, section, state) => {
    searchLegislation.mockResolvedValue(zeroHits());
    await runToolContract(risLookupCitation, {
      citation,
      in_force_as_of,
      ...(state !== undefined && { state }),
    });
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      title,
      sectionFrom: section,
      sectionTo: section,
      ...(state !== undefined && { state }),
    });
  });

  it.each<[string, string]>([
    ['Verordnung nach dem Tierschutzgesetz § 6', 'Verordnung nach dem Tierschutzgesetz'],
    ['§ 6 Verordnung zum DSG', 'Verordnung zum DSG'],
    ['§ 6 Bundesgesetz über die Presse', 'Bundesgesetz über die Presse'],
    ['§ 1 Gesetz zum Schutze des Hausrechtes', 'Gesetz zum Schutze des Hausrechtes'],
    [
      'Art. 1 Änderung des Finanzausgleichsgesetzes 1985',
      'Änderung des Finanzausgleichsgesetzes 1985',
    ],
    ['§ 1 Durchführung des Grenzgängerabkommens', 'Durchführung des Grenzgängerabkommens'],
    ['AM-VO § 1', 'AM-VO'],
    [
      'In-vitro-Fertilisationsbehandlungs-Verordnung § 1',
      'In-vitro-Fertilisationsbehandlungs-Verordnung',
    ],
    ['GEM § 6', 'GEM'],
    ['AB § 6', 'AB'],
  ])('keeps negative control "%s" intact → "%s"', async (citation, title) => {
    searchLegislation.mockResolvedValue(zeroHits());
    await runToolContract(risLookupCitation, { citation, in_force_as_of });
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({ title });
  });

  it('composes article + genitive normalization with version clauses (idF / aF)', async () => {
    searchLegislation.mockResolvedValue(page('search-brkons-dsg-section-6.json'));
    for (const citation of [
      '§ 6 des Datenschutzgesetzes aF',
      '§ 6 des Datenschutzgesetzes idF BGBl I 2017/120',
    ]) {
      searchLegislation.mockClear();
      const result = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect(searchLegislation).toHaveBeenCalledTimes(1);
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
        title: 'Datenschutzgesetz',
        sectionFrom: '6',
      });
      expect(result.structuredContent).toMatchObject({
        found: true,
        record: { document_number: 'NOR40195902' },
        resolution_note: expect.stringContaining('The version the cite names was not applied'),
      });
    }
  });

  it.each<[string, (n: number) => string]>([
    ['lead-ins before law-first norm', (n) => `${'nach '.repeat(n / 5)}DSG § 6`],
    ['repeated articles before law', (n) => `§ 6 ${'des '.repeat(n / 4)}ABGB`],
    ['genitive law title with long prefix', (n) => `§ 6 des ${'a'.repeat(n)}gesetzes`],
    ['one long line of lead-ins ending in break', (n) => `${'gemäß '.repeat(n / 6)}\nDSG § 6`],
    [
      'breaks throughout lead-in and genitive',
      (n) => `gemäß${'  \r\n'.repeat(n / 4)}§ 6 des Datenschutzgesetzes`,
    ],
  ])('linear time (#184): %s', { timeout: 0 }, async (_shape, build) => {
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution(build, {}, 1_250);
  });

  it('linear time (5k–320k, #184): digit run inside genitive law title', {
    timeout: 0,
  }, async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution((n) => `§ 6 des A${'1'.repeat(n)}gesetzes`, {});
  });
});

describe('risLookupCitation — Refugee Convention aliases (GFK, FlKonv, Genfer Flüchtlingskonvention) and Abschnitt sub-provisions (#191)', () => {
  const in_force_as_of = '2026-12-22';
  const REFUGEE_TITLE = 'Konvention über die Rechtsstellung der Flüchtlinge';

  it.each([
    'Art. 1 GFK',
    'art. 1 gfk',
    'FlKonv Art1 AbschnA Z2;',
    'Art. 1 Abschnitt A Z 2 GFK',
    'Art. 1 Abschn. A Z 2 GFK',
    'Art. 1 AbschnA Z 2 GFK',
    'Art. 1 Abschnitt F lit. b GFK',
    'GFK Art. 1 Abschnitt A Z 2',
    'FlKonv Art1AbschnA Z2',
    'Art. 1 Genfer Flüchtlingskonvention',
    'Art. 1 der Genfer Flüchtlingskonvention',
    '(Art. 1 Abschnitt A Z 2 der GFK)',
    '(FlKonv Art1 AbschnA Z2;)',
    'gemäß FlKonv Art1 AbschnA Z2;',
    'gemäß Art. 1 Abschnitt A Z 2 der GFK',
    'Art. 1 Abschnitt A lit. a) GFK',
  ])('resolves "%s" → NOR40054674 in 1 request with no mismatch warning', async (citation) => {
    searchLegislation.mockResolvedValue(page('search-brkons-refugee-conv-article-1.json'));
    const result = await runToolContract(risLookupCitation, { citation, in_force_as_of });
    expect(searchLegislation).toHaveBeenCalledTimes(1);
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      application: 'BrKons',
      title: REFUGEE_TITLE,
      sectionFrom: '1',
      sectionTo: '1',
      sectionType: 'Artikel',
    });
    expect(result.structuredContent).toMatchObject({
      found: true,
      kind: 'norm',
      record: { document_number: 'NOR40054674' },
      resolution_note: expect.stringContaining(`title "${REFUGEE_TITLE}"`),
    });
    const note = (result.structuredContent as { resolution_note: string }).resolution_note;
    expect(note).not.toContain('RIS files the law returned under');
    expectSameOnBothSurfaces(result);
  });

  it.each(['Art. 33 GFK', 'FlKonv Art 33', 'Art. 33 Genfer Flüchtlingskonvention'])(
    'resolves "%s" → NOR40054706 in 1 request',
    async (citation) => {
      searchLegislation.mockResolvedValue(page('search-brkons-refugee-conv-article-33.json'));
      const result = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect(searchLegislation).toHaveBeenCalledTimes(1);
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
        title: REFUGEE_TITLE,
        sectionFrom: '33',
        sectionTo: '33',
        sectionType: 'Artikel',
      });
      expect(result.structuredContent).toMatchObject({
        found: true,
        record: { document_number: 'NOR40054706' },
      });
      expectSameOnBothSurfaces(result);
    },
  );

  it.each(['GFK', 'FlKonv', 'Genfer Flüchtlingskonvention'])(
    'resolves bare "%s" to the Refugee Convention in 1 request',
    async (citation) => {
      searchLegislation.mockResolvedValue(page('search-brkons-refugee-conv-article-1.json'));
      const result = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect(searchLegislation).toHaveBeenCalledTimes(1);
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
        application: 'BrKons',
        title: REFUGEE_TITLE,
      });
      expect(searchLegislation.mock.calls[0]?.[0]).not.toHaveProperty('sectionFrom');
      expect(result.structuredContent).toMatchObject({
        found: true,
        record: { document_number: 'NOR40054674' },
      });
      const note = (result.structuredContent as { resolution_note: string }).resolution_note;
      expect(note).not.toContain('RIS files the law returned under');
      expectSameOnBothSurfaces(result);
    },
  );

  it('strips Abschnitt across numbers, Roman numerals, EU acts, SectionOnly, and . -chains', async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    await runToolContract(risLookupCitation, { citation: '§ 1 Abschnitt 2 ABGB', in_force_as_of });
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      title: 'ABGB',
      sectionFrom: '1',
      sectionType: 'Paragraph',
    });

    searchLegislation.mockClear();
    await runToolContract(risLookupCitation, {
      citation: 'Art. 1 Abschnitt II B-VG',
      in_force_as_of,
    });
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      title: 'B-VG',
      sectionFrom: '1',
      sectionType: 'Artikel',
    });

    searchLegislation.mockClear();
    const eu = await runToolContract(risLookupCitation, { citation: 'Art. 1 Abschnitt A DSGVO' });
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(eu.structuredContent).toMatchObject({
      found: false,
      kind: 'norm',
      guidance: expect.stringContaining('EUR-Lex'),
    });

    for (const bare of ['Art. 1 Abschnitt A Z 2', 'Art. 1 Abschn. A Z 2']) {
      searchLegislation.mockClear();
      const res = await runToolContract(risLookupCitation, { citation: bare });
      expect(searchLegislation).not.toHaveBeenCalled();
      expect(res.structuredContent).toMatchObject({
        found: false,
        kind: 'norm',
        guidance: expect.stringContaining('names a provision, Art 1, but no law'),
      });
    }

    searchLegislation.mockClear();
    searchLegislation.mockResolvedValue(page('search-brkons-refugee-conv-article-1.json'));
    const chain = await runToolContract(risLookupCitation, {
      citation: 'FlKonv Art1 Abschn. A Z2. AsylG 2005 §3',
      in_force_as_of,
    });
    expect(searchLegislation).toHaveBeenCalledTimes(1);
    expect(chain.structuredContent).toMatchObject({
      found: true,
      record: { document_number: 'NOR40054674' },
      resolution_note: expect.stringContaining('The entry also cites AsylG 2005 §3'),
    });
    expectSameOnBothSurfaces(chain);
  });

  it('preserves negative controls: Abschnittsbevollmächtigter, titles with Abschnitt, and explicit state hint', async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    await runToolContract(risLookupCitation, {
      citation: '§ 1 Abschnittsbevollmächtigter',
      in_force_as_of,
    });
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      title: 'Abschnittsbevollmächtigter',
      sectionFrom: '1',
    });

    searchLegislation.mockClear();
    await runToolContract(risLookupCitation, {
      citation: 'Laichschonstätte Abschnitt der Traisen im Gemeindegebiet Türnitz',
      in_force_as_of,
    });
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      title: 'Laichschonstätte Abschnitt der Traisen im Gemeindegebiet Türnitz',
    });

    searchLegislation.mockClear();
    await runToolContract(risLookupCitation, {
      citation: 'Art. 1 GFK',
      state: 'wien',
      in_force_as_of,
    });
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      application: 'LrKons',
      state: 'wien',
      title: 'GFK',
      sectionFrom: '1',
      sectionType: 'Artikel',
    });
  });

  it.each<[string, (n: number) => string]>([
    ['repeated Abschnitt sub-provisions', (n) => `Art. 1 ${'Abschnitt A '.repeat(n / 12)}GFK`],
    ['repeated compact AbschnA sub-provisions', (n) => `Art. 1 ${'AbschnA '.repeat(n / 8)}GFK`],
    [
      'repeated Abschn. in chain',
      (n) => `FlKonv Art1 ${'Abschn. A '.repeat(n / 10)}. AsylG 2005 §3`,
    ],
    ['repeated Roman I after Abschnitt', (n) => `Art. 1 Abschnitt ${'I'.repeat(n)}x GFK`],
    [
      'one long line of Abschnitt ending in break',
      (n) => `${'Art. 1 Abschn. A '.repeat(n / 17)}\nGFK`,
    ],
    ['breaks throughout Abschnitt', (n) => `Art. 1${'  \r\n'.repeat(n / 4)}Abschnitt A GFK`],
  ])('linear time (#191): %s', { timeout: 0 }, async (_shape, build) => {
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution(build, {}, 1_250);
  });

  it('linear time (5k–320k, #191): digit run after Abschnitt', { timeout: 0 }, async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution((n) => `Art. 1 Abschnitt ${'1'.repeat(n)} GFK`, {});
  });
});

describe('risLookupCitation — spelled-out gazette citations and BGBI prefix (#181)', () => {
  const in_force_as_of = '2026-12-22';

  it.each<[string, string, Record<string, unknown>, string, 'auto' | 'gazette']>([
    [
      'Bundesgesetzblatt Teil eins, Nr. 165 aus 1999',
      'search-bgblpdf-165-1999-part1.json',
      { application: 'BgblPdf', number: '165/1999', part: 'part1' },
      '1999_165_1',
      'auto',
    ],
    [
      'Bundesgesetzblatt Teil eins, Nr. 165 aus 1999',
      'search-bgblpdf-165-1999-part1.json',
      { application: 'BgblPdf', number: '165/1999', part: 'part1' },
      '1999_165_1',
      'gazette',
    ],
    [
      'Bundesgesetzblatt Teil 2, Nr. 35 aus 1997',
      'search-bgblpdf-35-1997-part2.json',
      { application: 'BgblPdf', number: '35/1997', part: 'part2' },
      '1997_35_2',
      'auto',
    ],
    [
      'Bundesgesetzblatt Teil 3, Nr. 62 aus 2013',
      'search-bgblauth-33-2013-part1.json',
      { application: 'BgblAuth', number: '62/2013', part: 'part3' },
      'BGBLA_2013_I_33',
      'auto',
    ],
    [
      'Bundesgesetzblatt Teil eins, 165 aus 1999',
      'search-bgblpdf-165-1999-part1.json',
      { application: 'BgblPdf', number: '165/1999', part: 'part1' },
      '1999_165_1',
      'auto',
    ],
    [
      'Bundesgesetzblatt Teil eins, , Nr 165 aus 1999',
      'search-bgblpdf-165-1999-part1.json',
      { application: 'BgblPdf', number: '165/1999', part: 'part1' },
      '1999_165_1',
      'auto',
    ],
    [
      'Bundesgesetzblatt Teil eins, Nummer 165 aus 1999',
      'search-bgblpdf-165-1999-part1.json',
      { application: 'BgblPdf', number: '165/1999', part: 'part1' },
      '1999_165_1',
      'auto',
    ],
    [
      'Bundesgesetzblatt Teil 1, Nr. 165 aus 1999',
      'search-bgblpdf-165-1999-part1.json',
      { application: 'BgblPdf', number: '165/1999', part: 'part1' },
      '1999_165_1',
      'auto',
    ],
    [
      'Bundesgesetzblatt Teil I, Nr. 165 aus 1999',
      'search-bgblpdf-165-1999-part1.json',
      { application: 'BgblPdf', number: '165/1999', part: 'part1' },
      '1999_165_1',
      'auto',
    ],
    [
      'Bundesgesetzblatt Teil zwei, Nr. 35 aus 1997',
      'search-bgblpdf-35-1997-part2.json',
      { application: 'BgblPdf', number: '35/1997', part: 'part2' },
      '1997_35_2',
      'auto',
    ],
    [
      'Bundesgesetzblatt Teil II, Nr. 35 aus 1997',
      'search-bgblpdf-35-1997-part2.json',
      { application: 'BgblPdf', number: '35/1997', part: 'part2' },
      '1997_35_2',
      'auto',
    ],
    [
      'Bundesgesetzblatt Teil drei, Nr. 62 aus 2013',
      'search-bgblauth-33-2013-part1.json',
      { application: 'BgblAuth', number: '62/2013', part: 'part3' },
      'BGBLA_2013_I_33',
      'auto',
    ],
    [
      'Bundesgesetzblatt Teil III, Nr. 62 aus 2013',
      'search-bgblauth-33-2013-part1.json',
      { application: 'BgblAuth', number: '62/2013', part: 'part3' },
      'BGBLA_2013_I_33',
      'auto',
    ],
    [
      'Bundesgesetzblatt römisch zwei. Nr. 261 aus 2010',
      'search-bgblauth-33-2013-part1.json',
      { application: 'BgblAuth', number: '261/2010', part: 'part2' },
      'BGBLA_2013_I_33',
      'auto',
    ],
    [
      'BGBl römisch eins 2008/2',
      'search-bgblauth-33-2013-part1.json',
      { application: 'BgblAuth', number: '2/2008', part: 'part1' },
      'BGBLA_2013_I_33',
      'auto',
    ],
    [
      'Bundesgesetzblatt Nr. 194 aus 1961',
      'search-bgblpdf-194-1961.json',
      { application: 'BgblPdf', number: '194/1961' },
      '1961_194_0',
      'auto',
    ],
    [
      'Reichsgesetzblatt Nr. 189 aus 1902',
      'search-bgblalt-189-1902.json',
      { application: 'BgblAlt', number: '189/1902' },
      'rgb1902_0189_00685',
      'auto',
    ],
    [
      'RGBl. Nr. 189 aus 1902',
      'search-bgblalt-189-1902.json',
      { application: 'BgblAlt', number: '189/1902' },
      'rgb1902_0189_00685',
      'auto',
    ],
    [
      'Staatsgesetzblatt Nr. 1 aus 1945',
      'search-bgblpdf-1-1945.json',
      { application: 'BgblPdf', number: '1/1945' },
      '1945_1_0',
      'auto',
    ],
    [
      'StGBl. Nr. 1 aus 1945',
      'search-bgblpdf-1-1945.json',
      { application: 'BgblPdf', number: '1/1945' },
      '1945_1_0',
      'auto',
    ],
    [
      'BGBl.I Nr 120 aus 2016',
      'search-bgblauth-33-2013-part1.json',
      { application: 'BgblAuth', number: '120/2016', part: 'part1' },
      'BGBLA_2013_I_33',
      'auto',
    ],
    [
      '(Bundesgesetzblatt Teil eins, Nr. 165 aus 1999)',
      'search-bgblpdf-165-1999-part1.json',
      { application: 'BgblPdf', number: '165/1999', part: 'part1' },
      '1999_165_1',
      'auto',
    ],
    [
      'BGBI. I Nr. 33/2013',
      'search-bgblauth-33-2013-part1.json',
      { application: 'BgblAuth', number: '33/2013', part: 'part1' },
      'BGBLA_2013_I_33',
      'auto',
    ],
  ])(
    'resolves "%s" (%s) via 1 gazette request',
    async (citation, fixture, expectedParams, docNum, kind) => {
      searchGazette.mockResolvedValue(page(fixture));
      const result = await runToolContract(risLookupCitation, { citation, kind, in_force_as_of });
      expect(searchLegislation).not.toHaveBeenCalled();
      expect(searchGazette).toHaveBeenCalledTimes(1);
      expect(searchGazette.mock.calls[0]?.[0]).toEqual(expectedParams);
      expect(result.structuredContent).toMatchObject({
        found: true,
        kind: 'gazette',
        record: { document_number: docNum },
      });
      expectSameOnBothSurfaces(result);
    },
  );

  it.each<[string, string, string]>([
    ['Landesgesetzblatt Nr. 40 aus 2026', 'wien', '40/2026'],
    ['Landesgesetzblatt Nummer 40 aus 2026', 'wien', '40/2026'],
    ['LGBl.Nr. 64 aus 2010', 'tirol', '64/2010'],
    ['LGBl. für Wien Nr. 39 aus 1987', 'wien', '39/1987'],
  ])(
    'routes state spelled-out gazette "%s" (state %s) as LGBl. %s',
    async (citation, state, num) => {
      searchGazette.mockResolvedValue(page('search-lgblauth-40-2026-wien.json'));
      const result = await runToolContract(risLookupCitation, { citation, state });
      expect(searchLegislation).not.toHaveBeenCalled();
      expect(searchGazette).toHaveBeenCalledTimes(1);
      expect(searchGazette.mock.calls[0]?.[0]).toEqual({
        application: 'LgblAuth',
        number: num,
        state,
      });
      expect(result.structuredContent).toMatchObject({ found: true, kind: 'gazette' });
      expectSameOnBothSurfaces(result);
    },
  );

  it('normalizes every cite in a spelled-out gazette chain and names later cites cleanly', async () => {
    searchGazette.mockResolvedValue(page('search-bgblpdf-165-1999-part1.json'));
    const result = await runToolContract(risLookupCitation, {
      citation:
        'Bundesgesetzblatt Teil eins, Nr. 165 aus 1999, zuletzt geändert durch Bundesgesetzblatt Teil eins, Nr. 70 aus 2024',
      in_force_as_of,
    });
    expect(searchGazette).toHaveBeenCalledTimes(1);
    expect(searchGazette.mock.calls[0]?.[0]).toEqual({
      application: 'BgblPdf',
      number: '165/1999',
      part: 'part1',
    });
    expect(result.structuredContent).toMatchObject({
      found: true,
      kind: 'gazette',
      record: { document_number: '1999_165_1' },
      resolution_note: expect.stringContaining('BGBl. I Nr. 70/2024 (zuletzt geändert durch)'),
    });
    expectSameOnBothSurfaces(result);
  });

  it('resolves Case 3 ("Paragraph 6, DSG, Bundesgesetzblatt Teil eins, Nr. 165 aus 1999") to DSG § 6, never the gazette', async () => {
    searchLegislation.mockResolvedValue(page('search-brkons-dsg-section-6.json'));
    const result = await runToolContract(risLookupCitation, {
      citation: 'Paragraph 6, DSG, Bundesgesetzblatt Teil eins, Nr. 165 aus 1999',
      in_force_as_of,
    });
    expect(searchGazette).not.toHaveBeenCalled();
    expect(searchLegislation).toHaveBeenCalledTimes(1);
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      application: 'BrKons',
      title: 'DSG',
      sectionFrom: '6',
      sectionTo: '6',
      sectionType: 'Paragraph',
    });
    expect(result.structuredContent).toMatchObject({
      found: true,
      kind: 'norm',
      record: { document_number: 'NOR40195902' },
    });
    expectSameOnBothSurfaces(result);
  });

  it('preserves negative controls: bare gazette titles stay norm searches, dRGBl stays unread with 0 requests', async () => {
    for (const title of [
      'Bundesgesetzblattgesetz',
      'Bundesgesetz über das Bundesgesetzblatt 2004',
      'Verlautbarung der Verordnungen der Cybersicherheitsbehörde im Bundesgesetzblatt II',
      'Index zum Landesgesetzblatt für Tirol',
    ]) {
      searchLegislation.mockClear();
      searchGazette.mockClear();
      searchLegislation.mockResolvedValue(zeroHits());
      const res = await lookup({ citation: title, in_force_as_of });
      expect(searchGazette, title).not.toHaveBeenCalled();
      expect(searchLegislation, title).toHaveBeenCalled();
      expect(searchLegislation.mock.calls[0]?.[0], title).toMatchObject({ title });
      expect(res.kind, title).toBe('norm');
    }

    searchLegislation.mockClear();
    searchGazette.mockClear();
    const drgbl = await runToolContract(risLookupCitation, {
      citation: 'dRGBl. römisch eins S 807 aus 1938',
      in_force_as_of,
    });
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(searchGazette).not.toHaveBeenCalled();
    expect(drgbl.structuredContent).toMatchObject({ found: false });

    const drgblChain = await runToolContract(risLookupCitation, {
      citation:
        'dRGBl. römisch eins S 807 aus 1938, zuletzt geändert durch Bundesgesetzblatt Teil eins, Nr. 46 aus 2025',
      in_force_as_of,
    });
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(searchGazette).not.toHaveBeenCalled();
    expect(drgblChain.structuredContent).toMatchObject({
      found: false,
      kind: 'gazette',
      guidance: expect.stringContaining('BGBl. I Nr. 46/2025 (zuletzt geändert durch)'),
    });
    expectSameOnBothSurfaces(drgblChain);
  });

  it('handles state-suffixed organ with aus, state-missing spelled LGBl, forced kind norm on Case 3, and forced kind gazette on dRGBl', async () => {
    searchGazette.mockResolvedValue(page('search-lgblauth-40-2026-wien.json'));
    const noe = await lookup({ citation: 'LGBlNÖ Nr. 72 aus 2016' });
    expect(searchGazette.mock.calls[0]?.[0]).toEqual({
      application: 'LgblAuth',
      number: '72/2016',
      state: 'niederoesterreich',
    });
    expect(noe.found).toBe(true);

    searchGazette.mockClear();
    const needsState = await runToolContract(risLookupCitation, {
      citation: 'Landesgesetzblatt Nr. 40 aus 2026',
    });
    expect(searchGazette).not.toHaveBeenCalled();
    expect(needsState.structuredContent).toMatchObject({
      found: false,
      kind: 'gazette',
      guidance: expect.stringContaining('LGBl. Nr. 40/2026'),
    });
    expectSameOnBothSurfaces(needsState);

    searchLegislation.mockResolvedValue(page('search-brkons-dsg-section-6.json'));
    const forcedNorm = await lookup({
      citation: 'Paragraph 6, DSG, Bundesgesetzblatt Teil eins, Nr. 165 aus 1999',
      kind: 'norm',
      in_force_as_of,
    });
    expect(searchGazette).not.toHaveBeenCalled();
    expect(forcedNorm).toMatchObject({
      found: true,
      kind: 'norm',
      record: { document_number: 'NOR40195902' },
    });

    const forcedDrgbl = await lookup({
      citation: 'dRGBl. römisch eins S 807 aus 1938',
      kind: 'gazette',
    });
    expect(searchGazette).not.toHaveBeenCalled();
    expect(forcedDrgbl).toMatchObject({ found: false, kind: 'gazette' });
  });

  it.each<[string, (n: number) => string]>([
    [
      'repeated "Bundesgesetzblatt Teil " without numbers',
      (n) => 'Bundesgesetzblatt Teil '.repeat(Math.floor(n / 23)),
    ],
    [
      'repeated commas and spaces after Teil eins',
      (n) => `Bundesgesetzblatt Teil eins${', '.repeat(Math.floor(n / 2))}Nr. 165 aus 1999`,
    ],
    [
      'repeated spelled-out gazette chains',
      (n) =>
        'Bundesgesetzblatt Teil eins, Nr. 165 aus 1999, zuletzt geändert durch '.repeat(
          Math.floor(n / 70),
        ),
    ],
    [
      'one long line of spelled-out gazette prefixes ending in a break',
      (n) => `${'Bundesgesetzblatt Teil '.repeat(Math.floor(n / 23))}\ny`,
    ],
    [
      'breaks throughout a spelled-out gazette cite',
      (n) => `Bundesgesetzblatt${'  \r\n'.repeat(Math.floor(n / 4))}Teil eins, Nr. 165 aus 1999`,
    ],
  ])('stays linear (#181): %s', { timeout: 0 }, async (_shape, build) => {
    searchGazette.mockResolvedValue(zeroHits());
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution(build, {}, 1_250);
  });

  it.each<[string, (n: number) => string]>([
    ['digit run before aus', (n) => `Bundesgesetzblatt Teil eins, Nr. ${'1'.repeat(n)} aus 1999`],
    ['digit run after aus', (n) => `Bundesgesetzblatt Teil eins, Nr. 165 aus ${'1'.repeat(n)}`],
  ])('stays linear (5k–320k, #181): %s', { timeout: 0 }, async (_shape, build) => {
    searchGazette.mockResolvedValue(zeroHits());
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution(build, {});
  });
});

describe('risLookupCitation — "in der (Stamm)Fassung", "i.d.F.", and "i. d. F." version clauses (#182)', () => {
  const in_force_as_of = '2026-12-22';

  it.each([
    '§ 9 BFA-VG in der Fassung BGBl. I Nr. 56/2018',
    '§ 9 BFA-VG, in der Fassung des BGBl. I Nr. 56/2018',
    '§ 9 BFA-VG i.d.F. BGBl. I Nr. 56/2018',
    '§ 9 BFA-VG i. d. F. BGBl. I Nr. 56/2018',
    '§ 9 BFA-VG zuletzt in der Fassung BGBl. I Nr. 56/2018',
    '§ 9 BFA-VG, zuletzt in der Fassung BGBl. I Nr. 56/2018',
    'BFA-VG in der Fassung BGBl. I Nr. 56/2018 § 9',
    'BFA-VG § 9 in der Fassung BGBl. I Nr. 56/2018',
    'Paragraph 9, BFA-VG in der Fassung Bundesgesetzblatt Teil eins, Nr. 56 aus 2018',
    '§ 9 BFA-VG in der Stammfassung BGBl. I Nr. 87/2012',
    '§ 9 BFA-VG in der Stammfassung',
  ])(
    'resolves "%s" → BFA-VG § 9 (NOR40278181) in 1 request with version-not-applied note',
    async (citation) => {
      searchLegislation.mockResolvedValue(page('search-brkons-bfa-vg-section-9.json'));
      const result = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect(searchGazette).not.toHaveBeenCalled();
      expect(searchLegislation).toHaveBeenCalledTimes(1);
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
        application: 'BrKons',
        title: 'BFA-VG',
        sectionFrom: '9',
        sectionTo: '9',
        sectionType: 'Paragraph',
      });
      expect(result.structuredContent).toMatchObject({
        found: true,
        kind: 'norm',
        record: { document_number: 'NOR40278181' },
        resolution_note: expect.stringContaining('The version the cite names was not applied'),
      });
      expectSameOnBothSurfaces(result);
    },
  );

  it.each<[string, string, string]>([
    ['§ 254 ABGB in der Fassung des 2. ErwSchG', 'ABGB', '254'],
    ['§ 59 Abs. 4 GSpG in der Fassung , der GSpG-Novelle 2008', 'GSpG', '59'],
    ['MRG §16 Abs1 in der Fassung 3. WÄG Art 2', 'MRG', '16'],
    ['MRG §16 Abs1 i.d.F. 3. WÄG Art 2', 'MRG', '16'],
    ['MRG §16 Abs1 i. d. F. 3. WÄG Art 2', 'MRG', '16'],
  ])(
    'drops named amending act in "%s" → %s § %s with version-not-applied note',
    async (citation, title, section) => {
      searchLegislation.mockResolvedValue(
        pageRefiled('search-brkons-celex.json', { abbreviation: title }),
      );
      const result = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect(searchGazette).not.toHaveBeenCalled();
      expect(searchLegislation).toHaveBeenCalledTimes(1);
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
        title,
        sectionFrom: section,
        sectionTo: section,
        sectionType: 'Paragraph',
      });
      expect(result.structuredContent).toMatchObject({
        found: true,
        kind: 'norm',
        resolution_note: expect.stringContaining('The version the cite names was not applied'),
      });
      expect(
        (result.structuredContent as { resolution_note: string }).resolution_note,
      ).not.toContain('also cites');
      expectSameOnBothSurfaces(result);
    },
  );

  it.each([
    'BFA-VG in der Fassung BGBl. I Nr. 56/2018',
    'BFA-VG i.d.F. BGBl. I Nr. 56/2018',
    'BFA-VG i. d. F. BGBl. I Nr. 56/2018',
    'BFA-VG in der Stammfassung BGBl. I Nr. 87/2012',
  ])(
    'routes provision-free "%s" to bare BFA-VG with version-not-applied note, never gazette',
    async (citation) => {
      searchLegislation.mockResolvedValue(page('search-brkons-bfa-vg-section-9.json'));
      const result = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect(searchGazette).not.toHaveBeenCalled();
      expect(searchLegislation).toHaveBeenCalledTimes(1);
      expect(searchLegislation.mock.calls[0]?.[0]).toEqual({
        application: 'BrKons',
        inForceAsOf: in_force_as_of,
        pageSize: 100,
        title: 'BFA-VG',
      });
      expect(result.structuredContent).toMatchObject({
        found: true,
        kind: 'norm',
        resolution_note: expect.stringContaining('The version the cite names was not applied'),
      });
      expectSameOnBothSurfaces(result);
    },
  );

  it('preserves #82/#86 invariants and bare law titles carrying "in der Fassung" without provision or gazette', async () => {
    // Amending-act Roman Artikel keeps gazette route
    searchGazette.mockResolvedValue(zeroHits());
    await lookup({ citation: 'AngG in der Fassung des BG 3.7.1975 BGBl 1975/418 ArtII Abs1' });
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(searchGazette.mock.calls[0]?.[0]).toEqual({
      application: 'BgblPdf',
      number: '418/1975',
    });

    // Gazette-named law before clause keeps gazette route
    searchGazette.mockClear();
    await lookup({
      citation: '2. COVID-19-MaßnahmenV BGBl II 278/2021 in der Fassung BGBl II 394/2021 §11 Abs3',
    });
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(searchGazette.mock.calls[0]?.[0]).toEqual({
      application: 'BgblAuth',
      number: '278/2021',
      part: 'part2',
    });

    // Cite opening with clause keeps gazette reading
    for (const openClause of ['in der Fassung BGBl 1/2000 §1', 'i.d.F. BGBl 1/2000 §1']) {
      searchGazette.mockClear();
      searchLegislation.mockClear();
      await lookup({ citation: openClause });
      expect(searchLegislation, openClause).not.toHaveBeenCalled();
      expect(searchGazette.mock.calls[0]?.[0], openClause).toMatchObject({ number: '1/2000' });
    }

    // Bare law title carrying "in der Fassung" without provision or gazette stays intact
    searchLegislation.mockClear();
    searchGazette.mockClear();
    const title =
      'Abänderung des Bundes-Verfassungsgesetzes in der Fassung von 1929 hinsichtlich des Schulwesens';
    searchLegislation.mockResolvedValue(
      pageRefiled('search-brkons-celex.json', { shortTitle: title }),
    );
    const bare = await runToolContract(risLookupCitation, {
      citation: title,
      in_force_as_of: '2026-12-29',
    });
    expect(searchGazette).not.toHaveBeenCalled();
    expect(searchLegislation).toHaveBeenCalledTimes(1);
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({ title });
    expect((bare.structuredContent as { resolution_note: string }).resolution_note).not.toContain(
      'was not applied',
    );
  });

  it('handles . -chains carrying "in der Fassung" / "i. d. F." ordinals and lowercase stammfassung', async () => {
    for (const citation of [
      'MRG §16 Abs1 in der Fassung 3. WÄG Art 2. ZPO §1',
      'MRG §16 Abs1 i. d. F. des 3. WÄG Art 2. ZPO §1',
    ]) {
      searchLegislation.mockClear();
      searchLegislation.mockResolvedValue(
        pageRefiled('search-brkons-celex.json', { abbreviation: 'MRG' }),
      );
      const res = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect(searchLegislation).toHaveBeenCalledTimes(1);
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
        title: 'MRG',
        sectionFrom: '16',
      });
      expect(res.structuredContent).toMatchObject({
        found: true,
        kind: 'norm',
        resolution_note: expect.stringContaining('The version the cite names was not applied'),
      });
      expect((res.structuredContent as { resolution_note: string }).resolution_note).toContain(
        'The entry also cites ZPO §1',
      );
      expectSameOnBothSurfaces(res);
    }

    searchLegislation.mockClear();
    searchLegislation.mockResolvedValue(page('search-brkons-bfa-vg-section-9.json'));
    const lowerStamm = await lookup({
      citation: '§ 9 BFA-VG in der stammfassung',
      kind: 'norm',
      in_force_as_of,
    });
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      title: 'BFA-VG',
      sectionFrom: '9',
    });
    expect(lowerStamm).toMatchObject({
      found: true,
      kind: 'norm',
      resolution_note: expect.stringContaining('The version the cite names was not applied'),
    });
  });

  it.each<[string, (n: number) => string]>([
    [
      'repeated "in der Fassung " before section',
      (n) => `ABGB ${'in der Fassung '.repeat(Math.floor(n / 15))}§1`,
    ],
    [
      'repeated "in der Stammfassung " after law',
      (n) => `§ 9 BFA-VG ${'in der Stammfassung '.repeat(Math.floor(n / 20))}`,
    ],
    ['repeated "i.d.F. " runs', (n) => `ABGB ${'i.d.F. '.repeat(Math.floor(n / 7))}§1`],
    ['repeated "i. d. F. " runs', (n) => `ABGB ${'i. d. F. '.repeat(Math.floor(n / 9))}§1`],
    [
      'one long line of "in der Fassung" ending in a break',
      (n) => `ABGB §1${' in der Fassung'.repeat(Math.floor(n / 15))}\ny`,
    ],
    [
      'breaks throughout version clause',
      (n) => `§ 9 BFA-VG${'  \r\n'.repeat(Math.floor(n / 4))}in der Fassung BGBl. I Nr. 56/2018`,
    ],
  ])('stays linear (#182): %s', { timeout: 0 }, async (_shape, build) => {
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution(build, {}, 1_250);
  });

  it('stays linear (5k–320k, #182): ordinal digit run after "in der Fassung "', {
    timeout: 0,
  }, async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution(
      (n) => `MRG §16 Abs1 in der Fassung ${'1'.repeat(n)}. WÄG Art 2`,
      {},
    );
  });
});

describe('risLookupCitation — provision + law before a gazette reference resolves the provision (#189)', () => {
  const in_force_as_of = '2026-12-22';

  it.each<[string, string, string, string, 'Paragraph' | 'Artikel', 'auto' | 'norm']>([
    [
      '§ 28 Abs. 1 VwGVG, BGBl. I Nr. 33/2013',
      'search-brkons-vwgvg-section-28.json',
      'VwGVG',
      '28',
      'Paragraph',
      'auto',
    ],
    [
      '§ 28 Abs. 1 VwGVG, BGBl. I Nr. 33/2013',
      'search-brkons-vwgvg-section-28.json',
      'VwGVG',
      '28',
      'Paragraph',
      'norm',
    ],
    [
      '§ 28 Abs. 1 VwGVG BGBl. I Nr. 33/2013',
      'search-brkons-vwgvg-section-28.json',
      'VwGVG',
      '28',
      'Paragraph',
      'auto',
    ],
    [
      'VwGVG § 28 Abs. 1, BGBl. I Nr. 33/2013',
      'search-brkons-vwgvg-section-28.json',
      'VwGVG',
      '28',
      'Paragraph',
      'auto',
    ],
    [
      'VwGVG § 28 Abs. 1 BGBl. I Nr. 33/2013',
      'search-brkons-vwgvg-section-28.json',
      'VwGVG',
      '28',
      'Paragraph',
      'auto',
    ],
    [
      '§ 28 VwGVG, BGBI. I Nr. 33/2013',
      'search-brkons-vwgvg-section-28.json',
      'VwGVG',
      '28',
      'Paragraph',
      'auto',
    ],
    [
      '(§ 28 Abs. 1 VwGVG, BGBl. I Nr. 33/2013)',
      'search-brkons-vwgvg-section-28.json',
      'VwGVG',
      '28',
      'Paragraph',
      'auto',
    ],
    [
      '§ 6 DSG, BGBl. I Nr. 165/1999',
      'search-brkons-dsg-section-6.json',
      'DSG',
      '6',
      'Paragraph',
      'auto',
    ],
    [
      '§ 6 des DSG, BGBl. I Nr. 165/1999',
      'search-brkons-dsg-section-6.json',
      'DSG',
      '6',
      'Paragraph',
      'auto',
    ],
    [
      'Art. 1 GFK, BGBl. Nr. 55/1955',
      'search-brkons-refugee-conv-article-1.json',
      'Konvention über die Rechtsstellung der Flüchtlinge',
      '1',
      'Artikel',
      'auto',
    ],
  ])(
    'resolves "%s" (fixture %s) as norm %s %s (%s, kind %s) without version-not-applied note',
    async (citation, fixture, title, section, sectionType, kind) => {
      searchLegislation.mockResolvedValue(page(fixture));
      const result = await runToolContract(risLookupCitation, { citation, kind, in_force_as_of });
      expect(searchGazette).not.toHaveBeenCalled();
      expect(searchLegislation).toHaveBeenCalledTimes(1);
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
        application: 'BrKons',
        title,
        sectionFrom: section,
        sectionTo: section,
        sectionType,
      });
      expect(result.structuredContent).toMatchObject({ found: true, kind: 'norm' });
      expect(
        (result.structuredContent as { resolution_note: string }).resolution_note,
      ).not.toContain('was not applied');
      expectSameOnBothSurfaces(result);
    },
  );

  it('handles state and historical gazette organs, and composes with idF / idgF', async () => {
    searchLegislation.mockResolvedValue(page('search-lrkons-stmk-baug-section-5.json'));
    const stmk = await runToolContract(risLookupCitation, {
      citation: '§ 5 Stmk. BauG, LGBl. Nr. 59/1995',
      state: 'steiermark',
      in_force_as_of,
    });
    expect(searchGazette).not.toHaveBeenCalled();
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      application: 'LrKons',
      state: 'steiermark',
      title: 'Stmk. BauG',
      sectionFrom: '5',
    });
    expect(stmk.structuredContent).toMatchObject({
      found: true,
      kind: 'norm',
      record: { document_number: 'LST40001048' },
    });

    searchLegislation.mockClear();
    searchLegislation.mockResolvedValue(page('search-brkons-vwgvg-section-28.json'));
    const withIdf = await runToolContract(risLookupCitation, {
      citation: '§ 28 Abs. 1 VwGVG, BGBl. I Nr. 33/2013 idF BGBl. I Nr. 57/2018',
      in_force_as_of,
    });
    expect(searchGazette).not.toHaveBeenCalled();
    expect(withIdf.structuredContent).toMatchObject({
      found: true,
      kind: 'norm',
      record: { document_number: 'NOR40196850' },
      resolution_note: expect.stringContaining('The version the cite names was not applied'),
    });
    expectSameOnBothSurfaces(withIdf);

    searchLegislation.mockClear();
    const withIdgf = await runToolContract(risLookupCitation, {
      citation: '§ 28 Abs. 1 VwGVG, BGBl. I Nr. 33/2013 idgF',
      in_force_as_of,
    });
    expect(searchGazette).not.toHaveBeenCalled();
    expect(withIdgf.structuredContent).toMatchObject({
      found: true,
      kind: 'norm',
      record: { document_number: 'NOR40196850' },
    });
    expect(
      (withIdgf.structuredContent as { resolution_note: string }).resolution_note,
    ).not.toContain('was not applied');
  });

  it('on norm miss, makes 0 gazette searches and names the clean norm miss before offering the gazette', async () => {
    for (const [citation, expectedHead, expectedGazette] of [
      [
        '§ 999 VwGVG, BGBl. I Nr. 33/2013',
        'No document for VwGVG § 999 in force on 2026-12-22.',
        'BGBl. I Nr. 33/2013',
      ],
      [
        'VwGVG § 999 Abs. 1, BGBl. I Nr. 33/2013',
        'No document for VwGVG § 999 in force on 2026-12-22.',
        'BGBl. I Nr. 33/2013',
      ],
      [
        '§ 11 Abs. 3 2. COVID-19-MaßnahmenV, BGBl. II Nr. 278/2021',
        'No document for 2. COVID-19-MaßnahmenV § 11 in force on 2026-12-22.',
        'BGBl. II Nr. 278/2021',
      ],
    ] as const) {
      searchLegislation.mockClear();
      searchGazette.mockClear();
      searchLegislation.mockResolvedValue(zeroHits());
      const result = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect(searchGazette, citation).not.toHaveBeenCalled();
      expect(result.structuredContent).toMatchObject({ found: false, kind: 'norm' });
      const guidance = (result.structuredContent as { guidance: string }).guidance;
      expect(guidance.startsWith(expectedHead), citation).toBe(true);
      expect(guidance, citation).toContain(expectedGazette);
      expect(guidance.indexOf(expectedHead)).toBeLessThan(guidance.indexOf(expectedGazette));
      expectSameOnBothSurfaces(result);
    }
  });

  it.each([
    '2. COVID-19-MaßnahmenV BGBl II 278/2021 idF BGBl II 394/2021 §11 Abs3',
    '4. COVID-19-SchutzmaßnahmenV BGBI II 58/2021 idF BGBl II 111/2021 §2',
    'BGBl. I Nr. 33/2013',
    'BGBl. I Nr. 33/2013 Art. 1',
    'BGBl. I Nr. 33/2013 § 1',
    'AngG idF BGBl 1975/418 ArtII',
    '§ 1 BGBl. I Nr. 33/2013',
    'Art. 1 des BGBl. I Nr. 33/2013',
    'VwGVG, BGBl. I Nr. 33/2013',
  ])('negative control "%s" keeps its gazette reading', async (citation) => {
    searchGazette.mockResolvedValue(zeroHits());
    const result = await lookup({ citation, in_force_as_of });
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(searchGazette).toHaveBeenCalledTimes(1);
    expect(result.kind).toBe('gazette');
  });

  it('handles historical RGBl/StGBl organs, state miss guidance with state hint, forced kind gazette, and version-clause miss parity', async () => {
    for (const [citation, title, section] of [
      ['§ 64 Tierseuchengesetz, RGBl. Nr. 177/1909', 'Tierseuchengesetz', '64'],
      ['§ 1 Adelsaufhebungsgesetz, StGBl. Nr. 211/1919', 'Adelsaufhebungsgesetz', '1'],
      ['§§ 28 und 29 VwGVG, BGBl. I Nr. 33/2013', 'VwGVG', '28'],
      ['VwGVG §§ 28 und 29, BGBl. I Nr. 33/2013', 'VwGVG', '28'],
    ] as const) {
      searchLegislation.mockClear();
      searchGazette.mockClear();
      searchLegislation.mockResolvedValue(zeroHits());
      const res = await lookup({ citation, in_force_as_of });
      expect(searchGazette, citation).not.toHaveBeenCalled();
      expect(searchLegislation.mock.calls[0]?.[0], citation).toMatchObject({
        title,
        sectionFrom: section,
        sectionType: 'Paragraph',
      });
      expect(res.kind, citation).toBe('norm');
    }

    // State norm miss includes state hint in offered LGBl. recipe
    searchLegislation.mockClear();
    searchGazette.mockClear();
    searchLegislation.mockResolvedValue(zeroHits());
    const stateMiss = await runToolContract(risLookupCitation, {
      citation: '§ 999 Stmk. BauG, LGBl. Nr. 59/1995',
      state: 'steiermark',
      in_force_as_of,
    });
    expect(searchGazette).not.toHaveBeenCalled();
    expect(stateMiss.structuredContent).toMatchObject({
      found: false,
      kind: 'norm',
      guidance: expect.stringContaining('citation: "LGBl. Nr. 59/1995", state: \'steiermark\''),
    });
    expectSameOnBothSurfaces(stateMiss);

    // Base gazette + idF miss offers base gazette, NOT amending gazette
    searchLegislation.mockClear();
    const baseAndIdf = await lookup({
      citation: '§ 999 VwGVG, BGBl. I Nr. 33/2013 idF BGBl. I Nr. 57/2018',
      in_force_as_of,
    });
    expect(baseAndIdf.guidance).toContain('BGBl. I Nr. 33/2013');
    expect(baseAndIdf.guidance).not.toContain('57/2018');

    // Explicit kind: 'gazette' still resolves the gazette issue
    searchGazette.mockClear();
    searchGazette.mockResolvedValue(page('search-bgblauth-33-2013-part1.json'));
    const forcedGazette = await lookup({
      citation: '§ 28 Abs. 1 VwGVG, BGBl. I Nr. 33/2013',
      kind: 'gazette',
    });
    expect(searchGazette).toHaveBeenCalledTimes(1);
    expect(forcedGazette).toMatchObject({
      found: true,
      kind: 'gazette',
      record: { document_number: 'BGBLA_2013_I_33' },
    });
  });

  it.each<[string, (n: number) => string]>([
    [
      'long law text before gazette prefix',
      (n) => `§ 28 Abs. 1 ${'A'.repeat(n)}, BGBl. I Nr. 33/2013`,
    ],
    [
      'repeated gazette cites after provision',
      (n) => `§ 28 VwGVG${', BGBl. I Nr. 33/2013'.repeat(Math.floor(n / 21))}`,
    ],
    [
      'repeated bare gazette prefixes after provision',
      (n) => `§ 28 VwGVG, ${'BGBl. '.repeat(Math.floor(n / 6))}`,
    ],
    [
      'one long line of gazette cites ending in a break',
      (n) => `§ 28 VwGVG${', BGBl. I Nr. 33/2013'.repeat(Math.floor(n / 21))}\ny`,
    ],
    [
      'breaks throughout provision+law+gazette',
      (n) => `§ 28 VwGVG${'  \r\n'.repeat(Math.floor(n / 4))}, BGBl. I Nr. 33/2013`,
    ],
  ])('stays linear (#189): %s', { timeout: 0 }, async (_shape, build) => {
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution(build, {}, 1_250);
  });

  it('stays linear (5k–320k, #189): long gazette number after provision+law', {
    timeout: 0,
  }, async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution((n) => `§ 28 VwGVG, BGBl. I Nr. ${'1'.repeat(n)}/2013`, {});
  });
});

describe('risLookupCitation — "idgF" and current-version markers (#190)', () => {
  const in_force_as_of = '2026-12-29';

  it.each<[string, string, string, string]>([
    ['§ 28 VwGVG idgF', 'search-brkons-vwgvg-section-28.json', 'VwGVG', '28'],
    ['§ 28 VwGVG, idgF', 'search-brkons-vwgvg-section-28.json', 'VwGVG', '28'],
    ['§ 28 VwGVG idgF.', 'search-brkons-vwgvg-section-28.json', 'VwGVG', '28'],
    ['§ 6 DSG i.d.g.F.', 'search-brkons-dsg-section-6.json', 'DSG', '6'],
    ['§ 6 DSG i. d. g. F.', 'search-brkons-dsg-section-6.json', 'DSG', '6'],
    ['§ 6 DSG idjgF', 'search-brkons-dsg-section-6.json', 'DSG', '6'],
    ['§ 6 DSG i.d.j.g.F.', 'search-brkons-dsg-section-6.json', 'DSG', '6'],
    ['§ 6 DSG in der geltenden Fassung', 'search-brkons-dsg-section-6.json', 'DSG', '6'],
    ['§ 6 DSG in der jeweils geltenden Fassung', 'search-brkons-dsg-section-6.json', 'DSG', '6'],
    ['§ 6 DSG in der derzeit geltenden Fassung', 'search-brkons-dsg-section-6.json', 'DSG', '6'],
    [
      '§ 6 des Datenschutzgesetzes idgF',
      'search-brkons-dsg-section-6.json',
      'Datenschutzgesetz',
      '6',
    ],
    ['ABGB idgF § 879', 'search-brkons-abgb-section-879.json', 'ABGB', '879'],
    ['ABGB § 879 idgF', 'search-brkons-abgb-section-879.json', 'ABGB', '879'],
  ])(
    'drops bare current-version marker in "%s" (fixture %s) → %s § %s with no version-not-applied note',
    async (citation, fixture, title, section) => {
      searchLegislation.mockResolvedValue(page(fixture));
      const result = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect(searchGazette).not.toHaveBeenCalled();
      expect(searchLegislation).toHaveBeenCalledTimes(1);
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
        application: 'BrKons',
        title,
        sectionFrom: section,
        sectionTo: section,
        sectionType: 'Paragraph',
      });
      expect(result.structuredContent).toMatchObject({ found: true, kind: 'norm' });
      expect(
        (result.structuredContent as { resolution_note: string }).resolution_note,
      ).not.toContain('was not applied');
      expectSameOnBothSurfaces(result);
    },
  );

  it.each([
    'AsylG 2005 idgF',
    'AsylG 2005, idgF',
    'AsylG 2005 i.d.g.F.',
    'AsylG 2005 in der geltenden Fassung',
  ])(
    'drops bare current-version marker on bare law "%s" in 1 request with no version note',
    async (citation) => {
      searchLegislation.mockResolvedValue(page('search-brkons-asylg-section-3.json'));
      const result = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect(searchGazette).not.toHaveBeenCalled();
      expect(searchLegislation).toHaveBeenCalledTimes(1);
      expect(searchLegislation.mock.calls[0]?.[0]).toEqual({
        application: 'BrKons',
        inForceAsOf: in_force_as_of,
        pageSize: 100,
        title: 'AsylG 2005',
      });
      expect(result.structuredContent).toMatchObject({ found: true, kind: 'norm' });
      expect(
        (result.structuredContent as { resolution_note: string }).resolution_note,
      ).not.toContain('was not applied');
      expectSameOnBothSurfaces(result);
    },
  );

  it.each<[string, string, string, string, 'Paragraph' | 'Artikel']>([
    [
      '§ 13 AVG idgF BGBl. I Nr. 86/2026',
      'search-brkons-avg-section-13.json',
      'AVG',
      '13',
      'Paragraph',
    ],
    [
      'WrKonsÜbk Art. 61 idgF BGBl. Nr. 318/1969',
      'search-brkons-celex.json',
      'WrKonsÜbk',
      '61',
      'Artikel',
    ],
    [
      '§ 28 VwGVG in der geltenden Fassung BGBl. I Nr. 88/2023',
      'search-brkons-vwgvg-section-28.json',
      'VwGVG',
      '28',
      'Paragraph',
    ],
  ])(
    'routes "%s" (fixture %s) to norm %s %s (%s) WITH version-not-applied note',
    async (citation, fixture, title, section, sectionType) => {
      searchLegislation.mockResolvedValue(page(fixture));
      const result = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect(searchGazette).not.toHaveBeenCalled();
      expect(searchLegislation).toHaveBeenCalledTimes(1);
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
        title,
        sectionFrom: section,
        sectionTo: section,
        sectionType,
      });
      expect(result.structuredContent).toMatchObject({
        found: true,
        kind: 'norm',
        resolution_note: expect.stringContaining('The version the cite names was not applied'),
      });
      expectSameOnBothSurfaces(result);
    },
  );

  it('preserves negative controls: standalone idgF, dated historical clauses, and gazette-before-idgF (#82)', async () => {
    for (const standalone of ['idgF', 'in der geltenden Fassung']) {
      searchLegislation.mockClear();
      searchLegislation.mockResolvedValue(zeroHits());
      await lookup({ citation: standalone, in_force_as_of });
      expect(searchLegislation.mock.calls[0]?.[0], standalone).toMatchObject({ title: standalone });
    }

    searchLegislation.mockClear();
    searchLegislation.mockResolvedValue(zeroHits());
    await lookup({
      citation: 'ASVG in der vor dem 01.01.1989 geltenden Fassung §90',
      in_force_as_of,
    });
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      title: 'ASVG in der vor dem 01.01.1989 geltenden Fassung',
      sectionFrom: '90',
    });

    searchLegislation.mockClear();
    searchGazette.mockClear();
    searchGazette.mockResolvedValue(zeroHits());
    const tir = await lookup({ citation: 'Tir BauO LGBlTir 1928/12 idgF §3 Abs2', in_force_as_of });
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(searchGazette.mock.calls[0]?.[0]).toMatchObject({
      application: 'LgblAuth',
      number: '12/1928',
      state: 'tirol',
    });
    expect(tir.kind).toBe('gazette');

    // Word merely starting with idgF is not stripped
    searchLegislation.mockClear();
    searchLegislation.mockResolvedValue(zeroHits());
    await lookup({ citation: '§ 28 VwGVG idgFx', in_force_as_of });
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({ title: 'VwGVG idgFx' });
  });

  it('handles idgF + spelled gazette, dotted i.d.g.F. + gazette, abbreviation-first/provision-free idgF + gazette, and . -chain with i. d. g. F.', async () => {
    for (const [citation, fixture, title, section] of [
      [
        '§ 28 VwGVG idgF Bundesgesetzblatt Teil eins, Nr. 88 aus 2023',
        'search-brkons-vwgvg-section-28.json',
        'VwGVG',
        '28',
      ],
      [
        '§ 28 VwGVG i.d.g.F. BGBl. I Nr. 88/2023',
        'search-brkons-vwgvg-section-28.json',
        'VwGVG',
        '28',
      ],
      [
        '§ 28 VwGVG i. d. g. F. BGBl. I Nr. 88/2023',
        'search-brkons-vwgvg-section-28.json',
        'VwGVG',
        '28',
      ],
      ['AVG idgF BGBl. I Nr. 86/2026 § 13', 'search-brkons-avg-section-13.json', 'AVG', '13'],
      ['AVG idgF BGBl. I Nr. 86/2026', 'search-brkons-avg-section-13.json', 'AVG', undefined],
    ] as const) {
      searchLegislation.mockClear();
      searchGazette.mockClear();
      searchLegislation.mockResolvedValue(page(fixture));
      const res = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect(searchGazette, citation).not.toHaveBeenCalled();
      expect(searchLegislation.mock.calls[0]?.[0], citation).toMatchObject({
        title,
        ...(section !== undefined && { sectionFrom: section }),
      });
      expect(res.structuredContent, citation).toMatchObject({
        found: true,
        kind: 'norm',
        resolution_note: expect.stringContaining('The version the cite names was not applied'),
      });
      expectSameOnBothSurfaces(res);
    }

    // Dotted i. d. g. F. ending the first norm of a . -chain splits only at the final dot
    searchLegislation.mockClear();
    searchLegislation.mockResolvedValue(page('search-brkons-abgb-section-879.json'));
    const chain = await runToolContract(risLookupCitation, {
      citation: 'ABGB § 879 i. d. g. F. ZPO § 1',
      in_force_as_of,
    });
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      title: 'ABGB',
      sectionFrom: '879',
    });
    const note = (chain.structuredContent as { resolution_note: string }).resolution_note;
    expect(note).toContain('The entry also cites ZPO § 1');
    expect(note).not.toContain('was not applied');
    expectSameOnBothSurfaces(chain);
  });

  it.each<[string, (n: number) => string]>([
    ['repeated "idgF " runs', (n) => `§ 28 VwGVG ${'idgF '.repeat(Math.floor(n / 5))}`],
    ['repeated "i.d.g.F. " runs', (n) => `§ 6 DSG ${'i.d.g.F. '.repeat(Math.floor(n / 9))}`],
    ['repeated "i. d. g. F. " runs', (n) => `§ 6 DSG ${'i. d. g. F. '.repeat(Math.floor(n / 12))}`],
    [
      'repeated "in der jeweils geltenden Fassung " runs',
      (n) => `§ 6 DSG ${'in der jeweils geltenden Fassung '.repeat(Math.floor(n / 33))}`,
    ],
    [
      'one long line of "idgF" ending in a break',
      (n) => `§ 28 VwGVG${' idgF'.repeat(Math.floor(n / 5))}\ny`,
    ],
    [
      'breaks throughout current-version marker',
      (n) => `§ 28 VwGVG${'  \r\n'.repeat(Math.floor(n / 4))}in der geltenden Fassung`,
    ],
  ])('stays linear (#190): %s', { timeout: 0 }, async (_shape, build) => {
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution(build, {}, 1_250);
  });

  it('stays linear (5k–320k, #190): long law name before idgF', { timeout: 0 }, async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution((n) => `§ 28 A${'1'.repeat(n)} idgF`, {});
  });
});

describe('risLookupCitation — Roman-numbered Artikel (#183)', () => {
  const in_force_as_of = '2026-12-22';

  it.each<[string, string, string, string, 'Artikel' | 'Paragraph', string]>([
    [
      'EGZPO Art. XLII',
      'search-brkons-egzpo-article-42.json',
      'EGZPO',
      '42',
      'Artikel',
      'NOR12020116',
    ],
    [
      'Art. XLII EGZPO',
      'search-brkons-egzpo-article-42.json',
      'EGZPO',
      '42',
      'Artikel',
      'NOR12020116',
    ],
    [
      'EGZPO ArtXLII',
      'search-brkons-egzpo-article-42.json',
      'EGZPO',
      '42',
      'Artikel',
      'NOR12020116',
    ],
    ['Art. III EGVG', 'search-brkons-egvg-article-3.json', 'EGVG', '3', 'Artikel', 'NOR40258126'],
    ['art. III EGVG', 'search-brkons-egvg-article-3.json', 'EGVG', '3', 'Artikel', 'NOR40258126'],
    ['EGJN Art. IX', 'search-brkons-egjn-article-9.json', 'EGJN', '9', 'Artikel', 'NOR12039771'],
    ['Art. IX EGJN', 'search-brkons-egjn-article-9.json', 'EGJN', '9', 'Artikel', 'NOR12039771'],
    [
      'Art. XIIIa EGZPO',
      'search-brkons-egzpo-article-13a.json',
      'EGZPO',
      '13a',
      'Artikel',
      'NOR12038557',
    ],
    [
      'EGZPO Art. XIIIa',
      'search-brkons-egzpo-article-13a.json',
      'EGZPO',
      '13a',
      'Artikel',
      'NOR12038557',
    ],
    ['Art. V § 1 GGG', 'search-brkons-ggg-section-1.json', 'GGG', '1', 'Paragraph', 'NOR40144777'],
    ['GGG Art. V § 1', 'search-brkons-ggg-section-1.json', 'GGG', '1', 'Paragraph', 'NOR40144777'],
    ['GGG Art. V, § 1', 'search-brkons-ggg-section-1.json', 'GGG', '1', 'Paragraph', 'NOR40144777'],
    [
      '(GGG Art. V, § 1)',
      'search-brkons-ggg-section-1.json',
      'GGG',
      '1',
      'Paragraph',
      'NOR40144777',
    ],
    [
      'Art. V § 1 GGG idgF',
      'search-brkons-ggg-section-1.json',
      'GGG',
      '1',
      'Paragraph',
      'NOR40144777',
    ],
    [
      'Art. XVII § 2 EGZPO',
      'search-brkons-egzpo-article-17.json',
      'EGZPO',
      '2',
      'Paragraph',
      'NOR12160144',
    ],
    [
      'Art. XLII EGZPO, RGBl. Nr. 112/1895',
      'search-brkons-egzpo-article-42.json',
      'EGZPO',
      '42',
      'Artikel',
      'NOR12020116',
    ],
    [
      'Art. III EGVG, BGBl. I Nr. 87/2008',
      'search-brkons-egvg-article-3.json',
      'EGVG',
      '3',
      'Artikel',
      'NOR40258126',
    ],
  ])(
    'resolves "%s" → %s (%s %s) in 1 request',
    async (citation, fixtureName, title, section, sectionType, docNo) => {
      searchLegislation.mockResolvedValue(page(fixtureName));
      const result = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect(searchGazette).not.toHaveBeenCalled();
      expect(searchLegislation).toHaveBeenCalledTimes(1);
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
        title,
        sectionFrom: section,
        sectionTo: section,
        sectionType,
      });
      expect(result.structuredContent).toMatchObject({
        found: true,
        kind: 'norm',
        record: { document_number: docNo },
      });
      expectSameOnBothSurfaces(result);
    },
  );

  it('handles Roman Artikel ranges, lists, and standalone provisions (0 RIS reqs)', async () => {
    for (const [citation, expectedRemainder] of [
      ['Art. II-IV EGVG', '-IV'],
      ['Art. II und III EGVG', 'und III'],
    ] as const) {
      searchLegislation.mockClear();
      searchLegislation.mockResolvedValue(zeroHits());
      const res = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect(searchLegislation).toHaveBeenCalledTimes(1);
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
        title: 'EGVG',
        sectionFrom: '2',
        sectionTo: '2',
        sectionType: 'Artikel',
      });
      expect((res.structuredContent as { guidance: string }).guidance).toContain(
        `The remainder was not resolved: ${expectedRemainder}.`,
      );
      expectSameOnBothSurfaces(res);
    }

    searchLegislation.mockClear();
    searchLegislation.mockResolvedValue(zeroHits());
    const commaList = await runToolContract(risLookupCitation, {
      citation: 'EGVG Art. II, Art. III',
      in_force_as_of,
    });
    expect(searchLegislation).toHaveBeenCalledTimes(1);
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      title: 'EGVG',
      sectionFrom: '2',
      sectionTo: '2',
      sectionType: 'Artikel',
    });
    expect((commaList.structuredContent as { guidance: string }).guidance).toMatch(
      /The entry also cites EGVG Art(?:\. III| 3)/,
    );

    // Standalone Roman Artikel return SectionOnly offline (0 RIS requests, never NOR30003767).
    for (const [citation, label] of [
      ['Art. I', 'Art 1'],
      ['Art. XLII', 'Art 42'],
    ] as const) {
      searchLegislation.mockClear();
      const res = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect(searchLegislation).not.toHaveBeenCalled();
      expect(res.structuredContent).toMatchObject({
        found: false,
        kind: 'norm',
        guidance: expect.stringContaining(`names a provision, ${label}, but no law`),
      });
      expectSameOnBothSurfaces(res);
    }
  });

  it('preserves negative controls: lowercase Roman, invalid Roman, Art 15 A, ABGB §1330 A, and amending-act gazettes', async () => {
    for (const citation of ['Art. iv EGVG', 'Art. IIII EGVG', 'Art. VX EGVG', 'Art. IM EGVG']) {
      searchLegislation.mockClear();
      searchLegislation.mockResolvedValue(zeroHits());
      const res = await lookup({ citation, in_force_as_of });
      if (searchLegislation.mock.calls.length > 0) {
        expect(searchLegislation.mock.calls[0]?.[0], citation).not.toHaveProperty('sectionFrom');
      }
      expect(res.found, citation).toBe(false);
    }

    searchLegislation.mockClear();
    searchLegislation.mockResolvedValue(zeroHits());
    await lookup({ citation: 'Art 15 A B-VG', in_force_as_of });
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      title: 'B-VG',
      sectionFrom: '15A',
      sectionType: 'Artikel',
    });

    searchLegislation.mockClear();
    searchLegislation.mockResolvedValue(zeroHits());
    await lookup({ citation: 'ABGB §1330 A', in_force_as_of });
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      title: 'ABGB',
      sectionFrom: '1330',
      sectionType: 'Paragraph',
    });
  });

  it.each<[string, (n: number) => string]>([
    ['repeated Art. prefixes with no Roman numeral', (n) => 'Art. '.repeat(Math.floor(n / 5))],
    ['repeated Roman Artikel items', (n) => `EGZPO ${'Art. I '.repeat(Math.floor(n / 7))}`],
    [
      'one long line of Roman Artikel ending in a break',
      (n) => `${'Art. I x '.repeat(Math.floor(n / 9))}\ny`,
    ],
    [
      'breaks throughout Roman Artikel',
      (n) => `Art. XLII${'  \r\n'.repeat(Math.floor(n / 4))}EGZPO`,
    ],
  ])('stays linear (#183): %s', { timeout: 0 }, async (_shape, build) => {
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution(build, {}, 1_250);
  });

  it('stays linear (5k–320k, #183): long invalid Roman run after Art.', {
    timeout: 0,
  }, async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution((n) => `Art. ${'M'.repeat(n)} EGZPO`, {});
  });
});

describe('risLookupCitation — Art. X § Y paragraph fallback & euGuidance fold-in (#185)', () => {
  const in_force_as_of = '2026-12-22';

  it.each<[string, string, string, string, string]>([
    ['Art. 6 § 1 EMRK', 'search-brkons-emrk-article-6.json', '6', '1', 'NOR12016937'],
    ['EMRK Art 8 § 1', 'search-brkons-emrk-article-8.json', '8', '1', 'NOR12016939'],
    ['EMRK Art. 6 § 1', 'search-brkons-emrk-article-6.json', '6', '1', 'NOR12016937'],
    ['Art. 6, § 1 EMRK', 'search-brkons-emrk-article-6.json', '6', '1', 'NOR12016937'],
    ['EMRK Art. 6, § 1', 'search-brkons-emrk-article-6.json', '6', '1', 'NOR12016937'],
    ['(EMRK Art. 6, § 1)', 'search-brkons-emrk-article-6.json', '6', '1', 'NOR12016937'],
    ['Art. 6 § 1 lit. c EMRK', 'search-brkons-emrk-article-6.json', '6', '1', 'NOR12016937'],
    ['Art. 6 § 1 der EMRK', 'search-brkons-emrk-article-6.json', '6', '1', 'NOR12016937'],
  ])(
    'resolves "%s" via 2-request Artikel fallback to %s with paragraph note',
    async (citation, fixtureName, art, para, docNo) => {
      searchLegislation.mockResolvedValueOnce(zeroHits()).mockResolvedValueOnce(page(fixtureName));
      const result = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect(searchLegislation).toHaveBeenCalledTimes(2);
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
        title: 'EMRK',
        sectionFrom: para,
        sectionType: 'Paragraph',
      });
      expect(searchLegislation.mock.calls[1]?.[0]).toMatchObject({
        title: 'EMRK',
        sectionFrom: art,
        sectionTo: art,
        sectionType: 'Artikel',
      });
      expect(searchLegislation.mock.calls[0]?.[2]).toBe(searchLegislation.mock.calls[1]?.[2]);
      expect(result.structuredContent).toMatchObject({
        found: true,
        kind: 'norm',
        record: { document_number: docNo },
        resolution_note: expect.stringContaining(`read as paragraph ${para} of Art ${art}`),
      });
      expect(
        (result.structuredContent as { resolution_note: string }).resolution_note,
      ).not.toContain('also cites');
      expectSameOnBothSurfaces(result);
    },
  );

  it('rejects nonexistent § inside a §-bearing Artikel via the same-law § guard', async () => {
    for (const [citation, fallbackFixture, title, art] of [
      ['Art. 5 § 99 GGG', 'search-brkons-ggg-article-5.json', 'GGG', '5'],
      ['GGG Art. 5 § 99', 'search-brkons-ggg-article-5.json', 'GGG', '5'],
      ['Art. 17 § 99 EGZPO', 'search-brkons-egzpo-article-17.json', 'EGZPO', '17'],
      ['Art. 2 § 99 DSG', 'search-brkons-nor40212006.json', 'DSG', '2'],
    ] as const) {
      searchLegislation.mockClear();
      searchLegislation
        .mockResolvedValueOnce(zeroHits())
        .mockResolvedValueOnce(page(fallbackFixture));
      const result = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect(searchLegislation, citation).toHaveBeenCalledTimes(2);
      expect(result.structuredContent, citation).toMatchObject({
        found: false,
        kind: 'norm',
        guidance: expect.stringContaining(`${title} Art ${art} § 99`),
      });
      expectSameOnBothSurfaces(result);
    }
  });

  it('does not let an unrelated law carrying § on the same page block EMRK Art. 6', async () => {
    const emrk = page('search-brkons-emrk-article-6.json');
    const unrelated = page('search-brkons-ggg-article-5.json').hits[0]!;
    searchLegislation.mockResolvedValueOnce(zeroHits()).mockResolvedValueOnce({
      ...emrk,
      hits: [...emrk.hits, unrelated],
      total: emrk.total + 1,
    });
    const result = await runToolContract(risLookupCitation, {
      citation: 'Art. 6 § 1 EMRK',
      in_force_as_of,
    });
    expect(result.structuredContent).toMatchObject({
      found: true,
      kind: 'norm',
      record: { document_number: 'NOR12016937' },
    });
  });

  it('names Art X and section_type Artikel in guidance when both searches miss', async () => {
    for (const [citation, date, art] of [
      ['Art. 99 § 1 EMRK', '2026-12-22', '99'],
      ['Art. 6 § 1 EMRK', '1900-01-01', '6'],
    ] as const) {
      searchLegislation.mockClear();
      searchLegislation.mockResolvedValue(zeroHits());
      const result = await runToolContract(risLookupCitation, { citation, in_force_as_of: date });
      expect(searchLegislation).toHaveBeenCalledTimes(2);
      const guidance = (result.structuredContent as { guidance: string }).guidance;
      expect(guidance).toContain(`EMRK Art ${art} § 1`);
      expect(guidance).toContain(`section_from/to: '${art}', section_type: 'Artikel'`);
      expectSameOnBothSurfaces(result);
    }
  });

  it('preserves primary miss guidance with failurePhrase on fallback RIS failure, and rethrows caller abort', async () => {
    searchLegislation
      .mockResolvedValueOnce(zeroHits())
      .mockRejectedValueOnce(serviceUnavailable('RIS down'));
    const failed = await runToolContract(risLookupCitation, {
      citation: 'Art. 6 § 1 EMRK',
      in_force_as_of,
    });
    expect(failed.isError).not.toBe(true);
    const guidance = (failed.structuredContent as { guidance: string }).guidance;
    expect(guidance).toContain('No document for EMRK Art 6 § 1');
    expect(guidance).toContain(
      "The fallback search for Art 6 (section_type: 'Artikel') failed — RIS was unavailable",
    );

    searchLegislation.mockClear();
    const abortController = new AbortController();
    const abortError = new DOMException('Cancelled', 'AbortError');
    searchLegislation.mockResolvedValueOnce(zeroHits()).mockImplementationOnce(async () => {
      abortController.abort(abortError);
      throw abortError;
    });
    const ctx = createMockContext({
      errors: risLookupCitation.errors,
      signal: abortController.signal,
    });
    await expect(
      risLookupCitation.handler(
        risLookupCitation.input.parse({ citation: 'Art. 6 § 1 EMRK', in_force_as_of }),
        ctx,
      ),
    ).rejects.toThrow('Cancelled');
  });

  it('parses ordinal-led "1. ZPMRK Art. 1 § 1" identically to "Art. 1 § 1 1. ZPMRK"', async () => {
    for (const citation of ['1. ZPMRK Art. 1 § 1', 'Art. 1 § 1 1. ZPMRK']) {
      searchLegislation.mockClear();
      searchLegislation.mockResolvedValue(zeroHits());
      await lookup({ citation, in_force_as_of });
      expect(searchLegislation).toHaveBeenCalledTimes(2);
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
        title: '1. ZPMRK',
        sectionFrom: '1',
        sectionType: 'Paragraph',
      });
      expect(searchLegislation.mock.calls[1]?.[0]).toMatchObject({
        title: '1. ZPMRK',
        sectionFrom: '1',
        sectionType: 'Artikel',
      });
    }
  });

  it('euGuidance cites Art X (never § Y) offline with 0 RIS requests for EU acts (#185 fold-in)', async () => {
    for (const citation of ['Art. 6 § 1 DSGVO', 'DSGVO Art. 6 § 1', 'DSGVO Art. 6, § 1']) {
      searchLegislation.mockClear();
      const res = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect(searchLegislation, citation).not.toHaveBeenCalled();
      expect(res.structuredContent, citation).toMatchObject({
        found: false,
        kind: 'norm',
        guidance: expect.stringContaining('DSGVO Art 6 is EU law'),
      });
      const guidance = (res.structuredContent as { guidance: string }).guidance;
      expect(guidance, citation).toContain("norm: 'DSGVO Art6'");
      expect(guidance, citation).not.toContain('DSGVO § 1');
      expectSameOnBothSurfaces(res);
    }
  });
});

describe('risLookupCitation — comma between Artikel and § in law-first cites (#187)', () => {
  const in_force_as_of = '2026-12-22';

  it.each([
    'GGG Art. 5, § 1',
    'GGG, Art. 5, § 1',
    'GGG Art. 5, § 1 Abs. 1',
    'Art. 5, § 1 GGG',
    'GGG Art. 5 § 1',
  ])(
    'resolves "%s" → NOR40144777 (Art. 5 § 1) in 1 request with no also-cites clause',
    async (citation) => {
      searchLegislation.mockResolvedValue(page('search-brkons-ggg-section-1.json'));
      const res = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect(searchLegislation).toHaveBeenCalledTimes(1);
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
        title: 'GGG',
        sectionFrom: '1',
        sectionType: 'Paragraph',
      });
      expect(res.structuredContent).toMatchObject({
        found: true,
        kind: 'norm',
        record: { document_number: 'NOR40144777' },
      });
      expect((res.structuredContent as { resolution_note: string }).resolution_note).not.toContain(
        'The entry also cites',
      );
      expectSameOnBothSurfaces(res);
    },
  );

  it('keeps subsequent comma-joined provisions in others after merging Art. 5, § 1', async () => {
    searchLegislation.mockResolvedValue(page('search-brkons-ggg-section-1.json'));
    const twoParas = await runToolContract(risLookupCitation, {
      citation: 'GGG Art. 5, § 1, § 2',
      in_force_as_of,
    });
    expect(twoParas.structuredContent).toMatchObject({
      found: true,
      record: { document_number: 'NOR40144777' },
      resolution_note: expect.stringContaining('The entry also cites GGG Art 5 § 2'),
    });
    expectSameOnBothSurfaces(twoParas);

    searchLegislation.mockClear();
    searchLegislation.mockResolvedValue(page('search-brkons-ggg-section-1.json'));
    const nextArt = await runToolContract(risLookupCitation, {
      citation: 'GGG Art. 5, § 1, Art. 6',
      in_force_as_of,
    });
    expect(nextArt.structuredContent).toMatchObject({
      found: true,
      record: { document_number: 'NOR40144777' },
      resolution_note: expect.stringContaining('The entry also cites GGG Art. 6'),
    });
    expect(
      (nextArt.structuredContent as { resolution_note: string }).resolution_note,
    ).not.toContain('Art 5 Art. 6');
  });

  it('keeps negative controls as lists: Art. 7, Art. 18; Art. 2 Abs. 1, § 6; Art. 2 und/u § 6', async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    const twoArts = await lookup({ citation: 'B-VG Art. 7, Art. 18', in_force_as_of });
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      title: 'B-VG',
      sectionFrom: '7',
      sectionType: 'Artikel',
    });
    expect(twoArts.guidance).toContain('The entry also cites B-VG Art. 18');

    searchLegislation.mockClear();
    const withSub = await lookup({ citation: 'DSG Art. 2 Abs. 1, § 6', in_force_as_of });
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      title: 'DSG',
      sectionFrom: '2',
      sectionType: 'Artikel',
    });
    expect(withSub.guidance).toContain('The entry also cites DSG § 6');

    for (const [citation, rem] of [
      ['DSG Art. 2 und § 6', 'und § 6'],
      ['DSG Art. 2 u § 6', 'u § 6'],
    ] as const) {
      searchLegislation.mockClear();
      const joined = await lookup({ citation, in_force_as_of });
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
        title: 'DSG',
        sectionFrom: '2',
        sectionType: 'Artikel',
      });
      expect(joined.guidance).toContain(`The remainder was not resolved: ${rem}.`);
    }
  });
});

describe('risLookupCitation — resolution_note and guidance for later provisions (#188)', () => {
  const in_force_as_of = '2026-12-22';

  it.each<[string, string, string, 'Artikel' | 'Paragraph', string]>([
    ['DSG §5 iVm B-VG, Art 9', 'DSG', '5', 'Paragraph', 'The entry also cites B-VG Art 9'],
    ['DSG §5 und B-VG, Art 9', 'DSG', '5', 'Paragraph', 'The entry also cites B-VG Art 9'],
    ['DSG §5 sowie B-VG, Art 9', 'DSG', '5', 'Paragraph', 'The entry also cites B-VG Art 9'],
    ['DSG §5 bzw. B-VG, Art 9', 'DSG', '5', 'Paragraph', 'The entry also cites B-VG Art 9'],
    ['DSG §5 i.V.m. B-VG, Art 9', 'DSG', '5', 'Paragraph', 'The entry also cites B-VG Art 9'],
    ['DSG §5 iVm B-VG, § 9', 'DSG', '5', 'Paragraph', 'The entry also cites B-VG § 9'],
    ['DSG Art. 2 iVm B-VG, Art. 9', 'DSG', '2', 'Artikel', 'The entry also cites B-VG Art. 9'],
    [
      'DSG §5 iVm B-VG, Art 9, Art 10',
      'DSG',
      '5',
      'Paragraph',
      'The entry also cites B-VG Art 9 and B-VG Art 10',
    ],
    [
      'DSG §5, §6 iVm B-VG, Art 9',
      'DSG',
      '5',
      'Paragraph',
      'The entry also cites DSG §6 and B-VG Art 9',
    ],
  ])(
    'switches active law on comma-provision in "%s" (both hit and miss)',
    async (citation, title, section, sectionType, expectedPhrase) => {
      searchLegislation.mockResolvedValue(page('search-brkons-dsg-section-6.json'));
      const hit = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect(searchLegislation).toHaveBeenCalledTimes(1);
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
        title,
        sectionFrom: section,
        sectionType,
      });
      expect((hit.structuredContent as { resolution_note: string }).resolution_note).toContain(
        expectedPhrase,
      );
      expectSameOnBothSurfaces(hit);

      searchLegislation.mockClear();
      searchLegislation.mockResolvedValue(zeroHits());
      const miss = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect((miss.structuredContent as { guidance: string }).guidance).toContain(expectedPhrase);
      expectSameOnBothSurfaces(miss);
    },
  );

  it('carries Art N onto later comma-joined § items in lists and . -chains without leaking onto Art items', async () => {
    searchLegislation.mockResolvedValue(page('search-brkons-ggg-section-1.json'));
    for (const [citation, expected] of [
      ['GGG Art5 §1, §2', 'The entry also cites GGG Art 5 §2'],
      ['GGG Art5 §1, §2, §3', 'The entry also cites GGG Art 5 §2 and GGG Art 5 §3'],
      ['GGG Art. V § 1, § 2', 'The entry also cites GGG Art 5 § 2'],
      ['GGG Art5 §1, Art 6', 'The entry also cites GGG Art 6'],
    ] as const) {
      searchLegislation.mockClear();
      const res = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect(res.structuredContent, citation).toMatchObject({
        found: true,
        record: { document_number: 'NOR40144777' },
        resolution_note: expect.stringContaining(expected),
      });
      if (citation.includes('Art 6')) {
        expect(
          (res.structuredContent as { resolution_note: string }).resolution_note,
        ).not.toContain('Art 5 Art 6');
      }
      expectSameOnBothSurfaces(res);
    }

    searchLegislation.mockClear();
    searchLegislation.mockResolvedValue(zeroHits());
    const chain = await runToolContract(risLookupCitation, {
      citation: 'ZPO §179. GGG Art5 §1, §2',
      in_force_as_of,
    });
    expect((chain.structuredContent as { guidance: string }).guidance).toContain(
      'The entry also cites GGG Art5 §1 and GGG Art 5 §2',
    );
  });

  it('captures joiners and second laws after law-first Art. N § M', async () => {
    for (const [citation, fixtureName, title, section, expected] of [
      [
        'DSG Art. 2 § 6 iVm § 7',
        'search-brkons-dsg-section-6.json',
        'DSG',
        '6',
        'The remainder was not resolved: iVm § 7.',
      ],
      [
        'GGG Art. 5 § 1 und § 2',
        'search-brkons-ggg-section-1.json',
        'GGG',
        '1',
        'The remainder was not resolved: und § 2.',
      ],
      [
        'GGG Art. 5, § 1 iVm § 2',
        'search-brkons-ggg-section-1.json',
        'GGG',
        '1',
        'The remainder was not resolved: iVm § 2.',
      ],
      [
        'GGG Art. 5 § 1 iVm B-VG Art. 9',
        'search-brkons-ggg-section-1.json',
        'GGG',
        '1',
        'The entry also cites B-VG Art. 9',
      ],
    ] as const) {
      searchLegislation.mockClear();
      searchLegislation.mockResolvedValue(page(fixtureName));
      const res = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect(searchLegislation, citation).toHaveBeenCalledTimes(1);
      expect(searchLegislation.mock.calls[0]?.[0], citation).toMatchObject({
        title,
        sectionFrom: section,
        sectionType: 'Paragraph',
      });
      expect(
        (res.structuredContent as { resolution_note: string }).resolution_note,
        citation,
      ).toContain(expected);
      expectSameOnBothSurfaces(res);
    }
  });

  it.each<[string, string, string, 'Artikel' | 'Paragraph', string]>([
    ['DSG Art2 iVm §6Abs1', 'DSG', '2', 'Artikel', 'iVm §6Abs1'],
    ['DSG §5 iVm §6Abs1', 'DSG', '5', 'Paragraph', 'iVm §6Abs1'],
    ['DSG §5Abs1 iVm §6Abs1', 'DSG', '5', 'Paragraph', 'Abs1 iVm §6Abs1'],
    ['DSG §5Abs1Z2 iVm §6', 'DSG', '5', 'Paragraph', 'Abs1Z2 iVm §6'],
    ['DSG Art2 iVm §6Abs1Z2', 'DSG', '2', 'Artikel', 'iVm §6Abs1Z2'],
    ['DSG Art2 iVm §6Abs1, Z2', 'DSG', '2', 'Artikel', 'iVm §6Abs1, Z2'],
    ['B-VG Art10 Abs1lit. b iVm §3', 'B-VG', '10', 'Artikel', 'Abs1lit. b iVm §3'],
  ])(
    'captures attached compact sub-provisions in "%s" remainder',
    async (citation, title, section, sectionType, expectedOmitted) => {
      searchLegislation.mockResolvedValue(zeroHits());
      const res = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect(searchLegislation).toHaveBeenCalledTimes(1);
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
        title,
        sectionFrom: section,
        sectionType,
      });
      expect((res.structuredContent as { guidance: string }).guidance).toContain(
        `The remainder was not resolved: ${expectedOmitted}.`,
      );
      expectSameOnBothSurfaces(res);
    },
  );

  it('does not falsely switch law on a trailing lowercase litera letter before a comma', async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    const res = await lookup({ citation: 'DSG §5 Abs1 lit a und b, §6', in_force_as_of });
    expect(res.guidance).toContain('The entry also cites DSG §6');
    expect(res.guidance).not.toContain('also cites b §6');
  });

  it.each<[string, (n: number) => string]>([
    [
      'repeated word-joiner law candidates before comma',
      (n) => `DSG §5${' und A'.repeat(Math.floor(n / 6))}, §6`,
    ],
    [
      'repeated suspended-hyphen und before comma',
      (n) => `DSG §5${' A- und'.repeat(Math.floor(n / 7))} B, §6`,
    ],
    [
      'repeated compact Abs1 tokens after joiner',
      (n) => `DSG Art2 iVm §6${'Abs1'.repeat(Math.floor(n / 4))}`,
    ],
    [
      'one long line of comma provisions ending in a break',
      (n) => `GGG Art5 §1${', §2'.repeat(Math.floor(n / 4))}\ny`,
    ],
    [
      'breaks throughout joined provisions',
      (n) => `DSG §5 iVm B-VG${'  \r\n'.repeat(Math.floor(n / 4))}, Art 9`,
    ],
  ])('stays linear (#188): %s', { timeout: 0 }, async (_shape, build) => {
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution(build, {}, 1_250);
  });

  it('stays linear (5k–320k, #188): long digit run after iVm § ending in .x', {
    timeout: 0,
  }, async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution((n) => `GGG Art1 iVm §${'1'.repeat(n)}.x`, {});
  });
});

describe('risLookupCitation — fix-round edge cases (#181–#190)', () => {
  const in_force_as_of = '2026-12-29';

  // Item 1: Abbreviation-first norms without sub-provisions followed by ", <gazette>" or ", <version>"
  it.each<[string, string, string, string, 'Paragraph' | 'Artikel', boolean]>([
    [
      'StGB § 75, BGBl. Nr. 60/1974',
      'search-brkons-stgb-section-1.json',
      'StGB',
      '75',
      'Paragraph',
      false,
    ],
    [
      'DSG § 6, BGBl. I Nr. 165/1999',
      'search-brkons-dsg-section-6.json',
      'DSG',
      '6',
      'Paragraph',
      false,
    ],
    [
      'DSG § 6, Bundesgesetzblatt Teil eins, Nr. 165 aus 1999',
      'search-brkons-dsg-section-6.json',
      'DSG',
      '6',
      'Paragraph',
      false,
    ],
    [
      'VwGVG § 28, BGBl. I Nr. 33/2013',
      'search-brkons-vwgvg-section-28.json',
      'VwGVG',
      '28',
      'Paragraph',
      false,
    ],
    [
      'VwGVG § 28,BGBl. I Nr. 33/2013',
      'search-brkons-vwgvg-section-28.json',
      'VwGVG',
      '28',
      'Paragraph',
      false,
    ],
    [
      'DSG §6Abs1, BGBl. I Nr. 165/1999',
      'search-brkons-dsg-section-6.json',
      'DSG',
      '6',
      'Paragraph',
      false,
    ],
    [
      'EGZPO Art. XLII, RGBl. Nr. 112/1895',
      'search-brkons-egzpo-article-42.json',
      'EGZPO',
      '42',
      'Artikel',
      false,
    ],
    [
      'BFA-VG § 9, in der Fassung BGBl. I Nr. 56/2018',
      'search-brkons-bfa-vg-section-9.json',
      'BFA-VG',
      '9',
      'Paragraph',
      true,
    ],
    [
      'BFA-VG § 9, zuletzt in der Fassung BGBl. I Nr. 56/2018',
      'search-brkons-bfa-vg-section-9.json',
      'BFA-VG',
      '9',
      'Paragraph',
      true,
    ],
    [
      'BFA-VG § 9, i.d.F. BGBl. I Nr. 56/2018',
      'search-brkons-bfa-vg-section-9.json',
      'BFA-VG',
      '9',
      'Paragraph',
      true,
    ],
    [
      'BFA-VG § 9, i. d. F. BGBl. I Nr. 56/2018',
      'search-brkons-bfa-vg-section-9.json',
      'BFA-VG',
      '9',
      'Paragraph',
      true,
    ],
    [
      'BFA-VG § 9, idF BGBl. I Nr. 56/2018',
      'search-brkons-bfa-vg-section-9.json',
      'BFA-VG',
      '9',
      'Paragraph',
      true,
    ],
    [
      'BFA-VG § 9, zuletzt idF BGBl. I Nr. 56/2018',
      'search-brkons-bfa-vg-section-9.json',
      'BFA-VG',
      '9',
      'Paragraph',
      true,
    ],
    [
      'BFA-VG § 9, in der Stammfassung',
      'search-brkons-bfa-vg-section-9.json',
      'BFA-VG',
      '9',
      'Paragraph',
      true,
    ],
    [
      'AVG § 13, idgF BGBl. I Nr. 86/2026',
      'search-brkons-avg-section-13.json',
      'AVG',
      '13',
      'Paragraph',
      true,
    ],
    ['ABGB § 879, idgF', 'search-brkons-abgb-section-879.json', 'ABGB', '879', 'Paragraph', false],
    ['ABGB § 879, idgF.', 'search-brkons-abgb-section-879.json', 'ABGB', '879', 'Paragraph', false],
    [
      'ABGB § 879, i.d.g.F.',
      'search-brkons-abgb-section-879.json',
      'ABGB',
      '879',
      'Paragraph',
      false,
    ],
    [
      'ABGB § 879, in der geltenden Fassung',
      'search-brkons-abgb-section-879.json',
      'ABGB',
      '879',
      'Paragraph',
      false,
    ],
    [
      'ABGB § 879, in der jeweils geltenden Fassung',
      'search-brkons-abgb-section-879.json',
      'ABGB',
      '879',
      'Paragraph',
      false,
    ],
    ['EMRK Art. 6, idgF', 'search-brkons-emrk-article-6.json', 'EMRK', '6', 'Artikel', false],
    [
      'VwGVG § 28, BGBl. I Nr. 33/2013 idF BGBl. I Nr. 57/2018',
      'search-brkons-vwgvg-section-28.json',
      'VwGVG',
      '28',
      'Paragraph',
      true,
    ],
    [
      'VwGVG § 28, (BGBl. I Nr. 33/2013)',
      'search-brkons-vwgvg-section-28.json',
      'VwGVG',
      '28',
      'Paragraph',
      false,
    ],
    [
      'BFA-VG § 9, (idF BGBl. I Nr. 56/2018)',
      'search-brkons-bfa-vg-section-9.json',
      'BFA-VG',
      '9',
      'Paragraph',
      true,
    ],
  ])(
    'Item 1: resolves abbreviation-first comma-tail "%s" → %s %s (%s, versionCited=%s)',
    async (citation, fixture, title, section, sectionType, versionCited) => {
      searchLegislation.mockResolvedValue(page(fixture));
      const res = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect(searchGazette).not.toHaveBeenCalled();
      expect(searchLegislation).toHaveBeenCalledTimes(1);
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
        title,
        sectionFrom: section,
        sectionTo: section,
        sectionType,
      });
      expect(res.structuredContent).toMatchObject({ found: true, kind: 'norm' });
      const note = (res.structuredContent as { resolution_note: string }).resolution_note;
      if (versionCited) {
        expect(note).toContain('The version the cite names was not applied');
      } else {
        expect(note).not.toContain('was not applied');
      }
      expectSameOnBothSurfaces(res);
    },
  );

  it('Item 1: extracts gazetteRef in miss guidance and preserves comma negative controls', async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    const miss = await runToolContract(risLookupCitation, {
      citation: 'VwGVG § 999, BGBl. I Nr. 33/2013',
      in_force_as_of,
    });
    expect(searchGazette).not.toHaveBeenCalled();
    expect(searchLegislation).toHaveBeenCalledTimes(1);
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      title: 'VwGVG',
      sectionFrom: '999',
      sectionType: 'Paragraph',
    });
    expect(miss.structuredContent).toMatchObject({
      found: false,
      kind: 'norm',
      guidance: expect.stringContaining('BGBl. I Nr. 33/2013'),
    });
    expectSameOnBothSurfaces(miss);

    // Negative controls: non-clause comma tails still fail offline (0 RIS calls).
    for (const unreadable of [
      'DSG §1, Artenschutz',
      'DSG §1, VStG',
      'DSG §1, Artenschutz idF BGBl. I Nr. 165/1999',
    ]) {
      searchLegislation.mockClear();
      searchGazette.mockClear();
      const res = await runToolContract(risLookupCitation, {
        citation: unreadable,
        in_force_as_of,
      });
      expect(searchLegislation, unreadable).not.toHaveBeenCalled();
      expect(searchGazette, unreadable).not.toHaveBeenCalled();
      expect(res.structuredContent, unreadable).toMatchObject({
        found: false,
        kind: 'norm',
        guidance: expect.stringContaining('Could not read a norm citation'),
      });
    }

    // Multi-provision comma lists and GGG Art. 5, § 1 merge stay unchanged.
    searchLegislation.mockClear();
    searchLegislation.mockResolvedValue(page('search-brkons-dsg-section-1.json'));
    const multi = await lookup({ citation: 'DSG §1, §24', in_force_as_of });
    expect(multi.resolution_note).toContain('The entry also cites DSG §24');

    searchLegislation.mockClear();
    searchLegislation.mockResolvedValue(page('search-brkons-ggg-section-1.json'));
    const merged = await lookup({ citation: 'GGG Art. 5, § 1', in_force_as_of });
    expect(merged.record).toMatchObject({ document_number: 'NOR40144777' });
    expect(merged.resolution_note).not.toContain('also cites');
  });

  // Item 2: Parenthesized promulgation gazettes and version/current-version clauses
  it.each<[string, string, string, string | undefined, boolean, string | undefined]>([
    [
      '§ 6 DSG (BGBl. I Nr. 165/1999)',
      'search-brkons-dsg-section-6.json',
      'DSG',
      '6',
      false,
      undefined,
    ],
    [
      '§ 6 DSG (Bundesgesetzblatt Teil eins, Nr. 165 aus 1999)',
      'search-brkons-dsg-section-6.json',
      'DSG',
      '6',
      false,
      undefined,
    ],
    [
      '§ 28 Abs. 1 VwGVG (BGBl. I Nr. 33/2013)',
      'search-brkons-vwgvg-section-28.json',
      'VwGVG',
      '28',
      false,
      undefined,
    ],
    [
      '§ 5 Stmk. BauG (LGBl. Nr. 59/1995)',
      'search-lrkons-stmk-baug-section-5.json',
      'Stmk. BauG',
      '5',
      false,
      'steiermark',
    ],
    [
      '§ 9 BFA-VG (idF BGBl. I Nr. 56/2018)',
      'search-brkons-bfa-vg-section-9.json',
      'BFA-VG',
      '9',
      true,
      undefined,
    ],
    [
      '§ 9 BFA-VG (in der Fassung BGBl. I Nr. 56/2018)',
      'search-brkons-bfa-vg-section-9.json',
      'BFA-VG',
      '9',
      true,
      undefined,
    ],
    [
      '§ 9 BFA-VG (i.d.F. BGBl. I Nr. 56/2018)',
      'search-brkons-bfa-vg-section-9.json',
      'BFA-VG',
      '9',
      true,
      undefined,
    ],
    [
      '§ 9 BFA-VG (zuletzt in der Fassung BGBl. I Nr. 56/2018)',
      'search-brkons-bfa-vg-section-9.json',
      'BFA-VG',
      '9',
      true,
      undefined,
    ],
    [
      '§ 9 BFA-VG (in der Stammfassung)',
      'search-brkons-bfa-vg-section-9.json',
      'BFA-VG',
      '9',
      true,
      undefined,
    ],
    ['§ 28 VwGVG (idgF)', 'search-brkons-vwgvg-section-28.json', 'VwGVG', '28', false, undefined],
    [
      '§ 28 VwGVG (in der geltenden Fassung)',
      'search-brkons-vwgvg-section-28.json',
      'VwGVG',
      '28',
      false,
      undefined,
    ],
    [
      '§ 13 AVG (idgF BGBl. I Nr. 86/2026)',
      'search-brkons-avg-section-13.json',
      'AVG',
      '13',
      true,
      undefined,
    ],
    ['VwGVG (idgF) § 28', 'search-brkons-vwgvg-section-28.json', 'VwGVG', '28', false, undefined],
    [
      'VwGVG (in der geltenden Fassung) § 28',
      'search-brkons-vwgvg-section-28.json',
      'VwGVG',
      '28',
      false,
      undefined,
    ],
    [
      'BFA-VG (idF BGBl. I Nr. 56/2018) § 9',
      'search-brkons-bfa-vg-section-9.json',
      'BFA-VG',
      '9',
      true,
      undefined,
    ],
    [
      'BFA-VG (in der Fassung BGBl. I Nr. 56/2018) § 9',
      'search-brkons-bfa-vg-section-9.json',
      'BFA-VG',
      '9',
      true,
      undefined,
    ],
    [
      'AVG (idgF BGBl. I Nr. 86/2026) § 13',
      'search-brkons-avg-section-13.json',
      'AVG',
      '13',
      true,
      undefined,
    ],
    [
      'AsylG 2005 (idgF)',
      'search-brkons-asylg-section-3.json',
      'AsylG 2005',
      undefined,
      false,
      undefined,
    ],
    [
      'BFA-VG (idF BGBl. I Nr. 56/2018)',
      'search-brkons-bfa-vg-section-9.json',
      'BFA-VG',
      undefined,
      true,
      undefined,
    ],
    ['ABGB (aF) § 879', 'search-brkons-abgb-section-879.json', 'ABGB', '879', true, undefined],
    ['§ 879 ABGB (aF)', 'search-brkons-abgb-section-879.json', 'ABGB', '879', true, undefined],
  ])(
    'Item 2: strips parenthesized gazette/version in "%s" cleanly → title "%s"',
    async (citation, fixture, title, section, versionCited, state) => {
      searchLegislation.mockResolvedValue(page(fixture));
      const res = await runToolContract(risLookupCitation, {
        citation,
        in_force_as_of,
        ...(state !== undefined && { state }),
      });
      expect(searchGazette).not.toHaveBeenCalled();
      expect(searchLegislation).toHaveBeenCalledTimes(1);
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
        title,
        ...(section !== undefined && { sectionFrom: section, sectionTo: section }),
        ...(state !== undefined && { state }),
      });
      expect(searchLegislation.mock.calls[0]?.[0]?.title).not.toContain('(');
      expect(res.structuredContent).toMatchObject({ found: true, kind: 'norm' });
      const note = (res.structuredContent as { resolution_note: string }).resolution_note;
      if (versionCited) {
        expect(note).toContain('The version the cite names was not applied');
      } else {
        expect(note).not.toContain('was not applied');
      }
      expectSameOnBothSurfaces(res);
    },
  );

  it('Item 2: preserves balanced parens in genuine law titles, offers clean gazetteRef on miss, and routes lawless parenthesized gazettes to gazette', async () => {
    // Miss guidance offers clean gazetteRef without trailing ")"
    searchLegislation.mockResolvedValue(zeroHits());
    const miss = await runToolContract(risLookupCitation, {
      citation: '§ 999 VwGVG (BGBl. I Nr. 33/2013)',
      in_force_as_of,
    });
    expect(searchGazette).not.toHaveBeenCalled();
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      title: 'VwGVG',
      sectionFrom: '999',
    });
    expect((miss.structuredContent as { guidance: string }).guidance).toContain(
      'citation: "BGBl. I Nr. 33/2013"',
    );
    expectSameOnBothSurfaces(miss);

    // Balanced inner parens in genuine titles stay intact (even before a parenthesized gazette/idgF).
    searchLegislation.mockClear();
    await lookup({
      citation: '§ 1 Wiener Mindestsicherungsgesetz (WMG) (LGBl. Nr. 38/2010)',
      state: 'wien',
      in_force_as_of,
    });
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      title: 'Wiener Mindestsicherungsgesetz (WMG)',
      sectionFrom: '1',
    });

    searchLegislation.mockClear();
    await lookup({
      citation: '§ 1 Staatsgrenze Österreich - Slowenien (Grenzabschn. II, IV bis VII u.a)',
      in_force_as_of,
    });
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      title: 'Staatsgrenze Österreich - Slowenien (Grenzabschn. II, IV bis VII u.a)',
      sectionFrom: '1',
    });

    searchLegislation.mockClear();
    const eu = await runToolContract(risLookupCitation, {
      citation: 'Art. 6 Verordnung (EU) 2016/679',
    });
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(eu.structuredContent).toMatchObject({
      found: false,
      kind: 'norm',
      guidance: expect.stringContaining('EUR-Lex'),
    });

    // Lawless provision + parenthesized gazette stays gazette, never Titel="(".
    searchLegislation.mockClear();
    searchGazette.mockClear();
    searchGazette.mockResolvedValue(zeroHits());
    const noLaw = await lookup({ citation: '§ 1 (BGBl. I Nr. 33/2013)', in_force_as_of });
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(searchGazette).toHaveBeenCalledTimes(1);
    expect(noLaw.kind).toBe('gazette');
  });

  // Item 3: Hyphenated Reichs-gesetzblatt / Reichsgesetz-blatt resolves as RGBl. (BgblAlt), never BGBl.
  it.each([
    'Reichs-gesetzblatt Nr. 189 aus 1902',
    'Reichsgesetz-blatt Nr. 189 aus 1902',
    'Reichs-Gesetz-Blatt Nr. 189 aus 1902',
    'Reichsgesetzblatt Nr. 189 aus 1902',
  ])('Item 3: resolves "%s" as RGBl. in BgblAlt (never BGBl.)', async (citation) => {
    searchGazette.mockResolvedValue(page('search-bgblalt-189-1902.json'));
    const res = await runToolContract(risLookupCitation, { citation });
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(searchGazette).toHaveBeenCalledTimes(1);
    expect(searchGazette.mock.calls[0]?.[0]).toEqual({
      application: 'BgblAlt',
      number: '189/1902',
    });
    expect(res.structuredContent).toMatchObject({
      found: true,
      kind: 'gazette',
      record: { document_number: 'rgb1902_0189_00685' },
    });
    expectSameOnBothSurfaces(res);
  });

  // Item 4: . -chain carrying i.d.g.F. / idgF. + amending gazette keeps version clause intact
  it.each([
    'ZPO § 179 i.d.g.F. BGBl. I Nr. 86/2026. ZPO § 275',
    'ZPO § 179 idgF. BGBl. I Nr. 86/2026. ZPO § 275',
    'ZPO § 179 i.d.j.g.F. BGBl. I Nr. 86/2026. ZPO § 275',
    'ZPO § 179 idjgF. BGBl. I Nr. 86/2026. ZPO § 275',
    'ZPO § 179 i. d. g. F. BGBl. I Nr. 86/2026. ZPO § 275',
    'ZPO § 179 i.d.g.F. des BGBl. I Nr. 86/2026. ZPO § 275',
    'ZPO § 179 i.d.g.F., BGBl. I Nr. 86/2026. ZPO § 275',
    'ZPO § 179, i.d.g.F. BGBl. I Nr. 86/2026. ZPO § 275',
  ])(
    'Item 4: keeps amending gazette on first norm in "%s" with versionCited and clean others',
    async (citation) => {
      searchLegislation.mockResolvedValue(
        pageRefiled('search-brkons-celex.json', { abbreviation: 'ZPO' }),
      );
      const res = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect(searchLegislation).toHaveBeenCalledTimes(1);
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
        title: 'ZPO',
        sectionFrom: '179',
        sectionTo: '179',
      });
      const note = (res.structuredContent as { resolution_note: string }).resolution_note;
      expect(note).toContain('The version the cite names was not applied');
      expect(note).toContain('The entry also cites ZPO § 275 — look it up as its own citation.');
      expect(note).not.toContain('also cites BGBl');
      expectSameOnBothSurfaces(res);
    },
  );

  it.each([
    'ZPO § 179 i.d.g.F. ZPO § 275',
    'ZPO § 179 idgF. ZPO § 275',
    'ZPO § 179 i.d.j.g.F. ZPO § 275',
    'ZPO § 179 idjgF. ZPO § 275',
  ])(
    'Item 4 negative control: bare "%s" still splits into two norms without versionCited',
    async (citation) => {
      searchLegislation.mockResolvedValue(
        pageRefiled('search-brkons-celex.json', { abbreviation: 'ZPO' }),
      );
      const res = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect(searchLegislation).toHaveBeenCalledTimes(1);
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
        title: 'ZPO',
        sectionFrom: '179',
      });
      const note = (res.structuredContent as { resolution_note: string }).resolution_note;
      expect(note).not.toContain('was not applied');
      expect(note).toContain('The entry also cites ZPO § 275 — look it up as its own citation.');
      expectSameOnBothSurfaces(res);
    },
  );

  // Item 5: Section-first comma-separated Roman Artikel lists
  it.each<[string, string, string, string]>([
    ['Art. I, II EGVG', 'EGVG', '1', ', II'],
    ['Art. I, II, III EGVG', 'EGVG', '1', ', II, III'],
    ['Art. II, IV EGJN', 'EGJN', '2', ', IV'],
    ['Artikel I, II, III EGVG', 'EGVG', '1', ', II, III'],
    ['Art. XIII, XIIIa EGZPO', 'EGZPO', '13', ', XIIIa'],
    ['Art. I und II EGVG', 'EGVG', '1', 'und II'],
  ])(
    'Item 5: resolves Roman Artikel list "%s" → %s Art %s (omitted "%s")',
    async (citation, title, section, omitted) => {
      searchLegislation.mockResolvedValue(zeroHits());
      const res = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect(searchLegislation).toHaveBeenCalledTimes(1);
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
        title,
        sectionFrom: section,
        sectionTo: section,
        sectionType: 'Artikel',
      });
      expect((res.structuredContent as { guidance: string }).guidance).toContain(
        `The remainder was not resolved: ${omitted}.`,
      );
      expectSameOnBothSurfaces(res);
    },
  );

  it('Item 5: handles bare Roman Artikel list offline and preserves negative controls', async () => {
    searchLegislation.mockClear();
    const bare = await runToolContract(risLookupCitation, {
      citation: 'Art. I, II, III',
      in_force_as_of,
    });
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(bare.structuredContent).toMatchObject({
      found: false,
      kind: 'norm',
      guidance: expect.stringContaining('names a provision, Art 1, but no law'),
    });
    expect((bare.structuredContent as { guidance: string }).guidance).toContain(', II, III');

    for (const [citation, title, section, sectionType] of [
      ['Art. I, B-VG', 'B-VG', '1', 'Artikel'],
      ['Art. 1, I-Law', 'I-Law', '1', 'Artikel'],
      ['Art. I, I-Law', 'I-Law', '1', 'Artikel'],
      ['§ 1, II EGVG', 'II EGVG', '1', 'Paragraph'],
    ] as const) {
      searchLegislation.mockClear();
      searchLegislation.mockResolvedValue(zeroHits());
      const res = await lookup({ citation, in_force_as_of });
      expect(searchLegislation.mock.calls[0]?.[0], citation).toMatchObject({
        title,
        sectionFrom: section,
        sectionType,
      });
      expect(res.guidance, citation).not.toContain('The remainder was not resolved');
    }

    // § 1, M / § 1, V stay SectionOnly (§ 1M / § 1V, 0 RIS calls, never a Roman Artikel list).
    for (const [citation, label] of [
      ['§ 1, M', '§ 1M'],
      ['§ 1, V', '§ 1V'],
    ] as const) {
      searchLegislation.mockClear();
      const res = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect(searchLegislation, citation).not.toHaveBeenCalled();
      expect(res.structuredContent, citation).toMatchObject({
        found: false,
        kind: 'norm',
        guidance: expect.stringContaining(`names a provision, ${label}, but no law`),
      });
      expect((res.structuredContent as { guidance: string }).guidance, citation).not.toContain(
        'The remainder was not resolved',
      );
    }

    for (const bad of ['Art. i, ii EGVG', 'Art. I, IC EGVG', 'Art. I, IIII EGVG']) {
      searchLegislation.mockClear();
      searchLegislation.mockResolvedValue(zeroHits());
      const res = await lookup({ citation: bad, in_force_as_of });
      expect(res.guidance, bad).not.toContain('The remainder was not resolved');
    }
  });

  // Item 6: Tool description narrows trailing ")" claim to accepting families only
  it('Item 6: tool description narrows trailing ")" prose to Abs/Z/Nr/TP, lit/sublit/Buchst., and Abschnitt/Abschn.', () => {
    expect(risLookupCitation.description).not.toMatch(
      /HS\/TS\/UAbs,\s*with optional trailing "\)"/,
    );
    expect(risLookupCitation.description).toContain('accepting an optional trailing ")"');
  });

  // Item 7: Preserve Salzburg "S. <Abbr>" prefix in dropLeadIn
  it.each<[string, string, string, string | undefined]>([
    ['S. BG § 1', 'S. BG', '1', 'salzburg'],
    ['S. LSG § 1', 'S. LSG', '1', 'salzburg'],
    ['gemäß S. BG § 1', 'S. BG', '1', 'salzburg'],
    ['im Sinne des S. BG § 1', 'S. BG', '1', 'salzburg'],
    ['s. S. BG § 1', 'S. BG', '1', 'salzburg'],
    ['s. DSG § 6', 'DSG', '6', undefined],
    ['S. § 6 DSG', 'DSG', '6', undefined],
    ['s. § 6 DSG', 'DSG', '6', undefined],
  ])('Item 7: "%s" searches title "%s" § %s', async (citation, title, section, state) => {
    searchLegislation.mockResolvedValue(zeroHits());
    await runToolContract(risLookupCitation, {
      citation,
      in_force_as_of,
      ...(state !== undefined && { state }),
    });
    expect(searchLegislation).toHaveBeenCalledTimes(1);
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      title,
      sectionFrom: section,
      sectionTo: section,
      ...(state !== undefined && { state }),
    });
  });

  // Linear-time guards across all edited scanners/regexes
  it.each<[string, (n: number) => string]>([
    [
      'Item 1: repeated comma-clauses after abbreviation-first provision',
      (n) => `DSG § 6${', idgF'.repeat(Math.floor(n / 6))}`,
    ],
    [
      'Item 2: many unmatched opening parens before gazette',
      (n) => `§ 6 DSG ${'('.repeat(n)}BGBl. I Nr. 165/1999`,
    ],
    ['Item 2: many unmatched opening parens before idgF', (n) => `§ 6 DSG ${'('.repeat(n)}idgF`],
    [
      'Item 4: repeated idgF. BGBl. in chain',
      (n) => `ZPO § 179 ${'idgF. '.repeat(Math.floor(n / 6))}ZPO § 275`,
    ],
    [
      'Item 5: repeated comma-separated Roman Artikel list',
      (n) => `Art. I${', II'.repeat(Math.floor(n / 4))} EGVG`,
    ],
    [
      'Item 7: repeated lead-in words before S. BG § 1',
      (n) => `${'gemäß '.repeat(Math.floor(n / 6))}S. BG § 1`,
    ],
  ])('stays linear (fix-round): %s', { timeout: 0 }, async (_shape, build) => {
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution(build, {}, 1_250);
  });

  it('stays linear (5k–320k, fix-round): long spaces after comma before BGBl.', {
    timeout: 0,
  }, async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution((n) => `DSG § 6,${' '.repeat(n)}BGBl. I Nr. 165/1999`, {});
  });
});

describe('risLookupCitation — comma-separated laws and joins after a version (#202)', () => {
  const in_force_as_of = '2026-12-22';

  it.each<[string, (n: number) => string]>([
    ['repeated comma laws', (n) => `DSG § 6${', StPO §252'.repeat(Math.floor(n / 11))}`],
    ['unclosed provision markers', (n) => `DSG § 6${', FPG §'.repeat(Math.floor(n / 7))}`],
    ['period continuations', (n) => `DSG § 6${'. §7'.repeat(Math.floor(n / 4))}`],
    ['overlapping ordinal prefixes', (n) => `DSG § 6${', 1. X'.repeat(Math.floor(n / 6))} § 7`],
    ['trailing line break', (n) => `§ 6 DSG${', X §1'.repeat(Math.floor(n / 6))}\ny`],
    ['embedded line breaks', (n) => `DSG § 6,${'  \r\n'.repeat(Math.floor(n / 4))}FPG § 52`],
    ['version before same-law join', (n) => `DSG § 6 idgF${' und § 7'.repeat(Math.floor(n / 8))}`],
  ])('stays linear for %s', { timeout: 0 }, async (_label, build) => {
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution(build, {}, 1250);
  });
  it('stays linear over whitespace before a section-first chain', { timeout: 0 }, async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution((n) => `DSG § 6.${' '.repeat(n)}§ 28 VwGVG`, {});
  });
  it('stays linear over 5k–320k digits before a law', { timeout: 0 }, async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution((n) => `§ 6 DSG, ${'1'.repeat(n)}. COVID-19-JuBG § 1`, {});
  });

  it.each<[string, string, string, string, boolean]>([
    ['AsylG 2005 § 8 Abs. 1, FPG § 52 Abs. 2', 'AsylG 2005', '8', 'FPG § 52 Abs. 2', false],
    ['ABGB §863 GI, ABGB §914 IIIb', 'ABGB', '863', 'ABGB §914 IIIb', false],
    ['StPO §252, StPO §281 Abs1 Z4 B', 'StPO', '252', 'StPO §281 Abs1 Z4 B', false],
    ['StGB §146,StGB §148a', 'StGB', '146', 'StGB §148a', false],
    ['StVO 1960 § 5 idF BGBl. I Nr. 122/2022 iVm § 99', 'StVO 1960', '5', 'StVO 1960 § 99', true],
    ['DSG § 6 i.d.g.F. und § 7', 'DSG', '6', 'DSG § 7', false],
    ['DSG § 6 a.F. sowie § 7', 'DSG', '6', 'DSG § 7', true],
    ['§ 6 DSG, FPG § 52 Abs. 2', 'DSG', '6', 'FPG § 52 Abs. 2', false],
    ['§ 6 DSG idF BGBl. I Nr. 10/2020 iVm § 7', 'DSG', '6', 'DSG § 7', true],
    [
      'DSG § 6, B-VG Art 9 idF BGBl. I Nr. 1/2020, Art 10',
      'DSG',
      '6',
      'B-VG Art 9 idF BGBl. I Nr. 1/2020 and B-VG Art 10',
      false,
    ],
    [
      'DSG § 6, § 7 idF BGBl. I Nr. 1/2020, FPG § 52',
      'DSG',
      '6',
      'DSG § 7 idF BGBl. I Nr. 1/2020 and FPG § 52',
      true,
    ],
    ['DSG § 6, B-VG, Art 9, Art 10', 'DSG', '6', 'B-VG Art 9 and B-VG Art 10', false],
    ['DSG § 6, GGG Art. 5, § 1, § 2', 'DSG', '6', 'GGG Art. 5 § 1 and GGG Art 5 § 2', false],
    [
      'ZPO § 179. ABGB §863 GI, ABGB §914 IIIb',
      'ZPO',
      '179',
      'ABGB §863 GI and ABGB §914 IIIb',
      false,
    ],
    [
      '§ 6 DSG. StPO §252, StPO §281 Abs1 Z4 B',
      'DSG',
      '6',
      'StPO §252 and StPO §281 Abs1 Z4 B',
      false,
    ],
    ['DSG § 6, FPG § 52. ZPO § 179', 'DSG', '6', 'FPG § 52 and ZPO § 179', false],
    [
      'DSG § 6, 1. COVID-19-JuBG § 1. ZPO § 179',
      'DSG',
      '6',
      '1. COVID-19-JuBG § 1 and ZPO § 179',
      false,
    ],
    [
      'ParteienG 2012 §1, §2. §4, §10, §11',
      'ParteienG 2012',
      '1',
      'ParteienG 2012 §2, ParteienG 2012 §4, ParteienG 2012 §10 and ParteienG 2012 §11',
      false,
    ],
    ['§ 6 DSG, BGBl. Nr. 165/1999 iVm FPG § 52', 'DSG', '6', 'FPG § 52', false],
    ['§ 6 DSG iVm FPG § 52 Abs. 2, § 53', 'DSG', '6', 'FPG § 52 Abs. 2 and FPG § 53', false],
    [
      'DSG § 6, FPG § 52, Abs 2 iVm B-VG Art 9, Art 10',
      'DSG',
      '6',
      'FPG § 52, Abs 2, B-VG Art 9 and B-VG Art 10',
      false,
    ],
    ['DSG § 6, FPG § 52, Abs 2, § 53', 'DSG', '6', 'FPG § 52, Abs 2 and FPG § 53', false],
    ['DSG § 6 idF BGBl I Nr. 1/2020 und B-VG Art 9', 'DSG', '6', 'B-VG Art 9', true],
    ['DSG § 6 idF BGBl I Nr. 1/2020 und Art 9 B-VG', 'DSG', '6', 'Art 9 B-VG', true],
    ['§ 6 DSG. § 28 VwGVG, FPG § 52', 'DSG', '6', '§ 28 VwGVG and FPG § 52', false],
    ['Art. 2 § 6 DSG, § 7', 'DSG', '6', 'DSG Art 2 § 7', false],
    [
      'DSG § 6, Maß- und Eichgesetz § 1, § 2',
      'DSG',
      '6',
      'Maß- und Eichgesetz § 1 and Maß- und Eichgesetz § 2',
      false,
    ],
  ])('searches only the first norm of "%s"', async (citation, title, section, named, version) => {
    searchLegislation.mockResolvedValue(
      pageRefiled('search-brkons-dsg-section-6.json', {
        abbreviation: title,
        sectionLabel: `§ ${section}`,
      }),
    );
    const res = await runToolContract(risLookupCitation, { citation, in_force_as_of });
    expect(searchLegislation.mock.calls.map(([params]) => params)).toEqual([
      expect.objectContaining({
        title,
        sectionFrom: section,
        sectionTo: section,
        sectionType: 'Paragraph',
      }),
    ]);
    expect(res.structuredContent).toMatchObject({
      found: true,
      kind: 'norm',
      resolution_note: expect.stringContaining(`The entry also cites ${named} —`),
    });
    expect(contentText(res).includes('was not applied')).toBe(version);
    expectSameOnBothSurfaces(res);
  });

  it.each([
    ['DSG § 999, B-VG Art 9, Art 10', 'B-VG Art 9 and B-VG Art 10'],
    ['DSG § 999 idF BGBl. I Nr. 10/2020 iVm § 7', 'DSG § 7'],
  ])('names later provisions on miss for "%s"', async (citation, named) => {
    searchLegislation.mockResolvedValue(zeroHits());
    const res = await runToolContract(risLookupCitation, { citation, in_force_as_of });
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      title: 'DSG',
      sectionFrom: '999',
    });
    expect(res.structuredContent).toMatchObject({
      found: false,
      guidance: expect.stringContaining(`The entry also cites ${named} —`),
    });
    expectSameOnBothSurfaces(res);
  });

  it.each([
    ['DSG § 6 und § 7', 'The remainder was not resolved: und § 7.'],
    ['DSG § 6 Abs 1, Abs 2', 'The remainder was not resolved: Abs 1, Abs 2.'],
    [
      'DSG § 6 iVm B-VG Art 9 idF BGBl. I Nr. 1/2020, Art 10',
      'The entry also cites B-VG Art 9 idF BGBl. I Nr. 1/2020 and B-VG Art 10',
    ],
  ])('preserves the scope of "%s"', async (citation, expected) => {
    searchLegislation.mockResolvedValue(page('search-brkons-dsg-section-6.json'));
    const res = await runToolContract(risLookupCitation, { citation, in_force_as_of });
    expect(res.structuredContent).toMatchObject({
      record: { document_number: 'NOR40195902' },
      resolution_note: expect.stringContaining(expected),
    });
    expect(contentText(res)).not.toContain('was not applied');
    expectSameOnBothSurfaces(res);
  });
});

describe('risLookupCitation — pre-change characterization for comma/joiner/chain invariants (#193, #197)', () => {
  const in_force_as_of = '2026-12-22';

  it.each<[string, string, string, 'Artikel' | 'Paragraph', string | undefined]>([
    ['GGG Art. 5, § 1 Abs. 1 Z 1 lit. a', 'GGG', '1', 'Paragraph', undefined],
    ['GGG Art. 5, § 1 erster Satz', 'GGG', '1', 'Paragraph', undefined],
    ['GGG Art. 5, § 1 Abs. 1 und 2', 'GGG', '1', 'Paragraph', undefined],
    ['GGG Art. 5, § 1 Abs. 1, Abs. 2', 'GGG', '1', 'Paragraph', undefined],
    ['GGG Art. 5, § 1 ff', 'GGG', '1', 'Paragraph', undefined],
    ['GGG Art. 5, § 1 f', 'GGG', '1f', 'Paragraph', undefined],
    ['GGG Art. 5, § 1 idgF', 'GGG', '1', 'Paragraph', undefined],
    ['GGG Art. 5, § 1 idF BGBl. I Nr. 1/2020', 'GGG', '1', 'Paragraph', undefined],
    ['GGG Art. 5, § 1, BGBl. Nr. 501/1984', 'GGG', '1', 'Paragraph', undefined],
    ['GGG Art. V, § 1', 'GGG', '1', 'Paragraph', undefined],
    ['GGG Art. 5, § 1 iVm B-VG Art 9', 'GGG', '1', 'Paragraph', 'The entry also cites B-VG Art 9'],
    ['DSG § 5 iVm B-VG Art 9', 'DSG', '5', 'Paragraph', 'The entry also cites B-VG Art 9'],
    [
      'Maß- und Eichgesetz § 1, § 2',
      'Maß- und Eichgesetz',
      '1',
      'Paragraph',
      'The entry also cites Maß- und Eichgesetz § 2',
    ],
    ['DSG § 5 Abs 1 und 2, § 6', 'DSG', '5', 'Paragraph', 'The entry also cites DSG § 6'],
    [
      'ZPO § 179. 1. COVID-19-JuBG § 1',
      'ZPO',
      '179',
      'Paragraph',
      'The entry also cites 1. COVID-19-JuBG § 1',
    ],
  ])(
    'pins existing behavior for "%s"',
    async (citation, title, section, sectionType, expectedNote) => {
      searchLegislation.mockResolvedValue(
        title === 'GGG' ? page('search-brkons-ggg-section-1.json') : zeroHits(),
      );
      const res = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
        title,
        sectionFrom: section,
        sectionType,
      });
      const text =
        (res.structuredContent as { guidance?: string; resolution_note?: string })
          .resolution_note ??
        (res.structuredContent as { guidance?: string }).guidance ??
        '';
      if (expectedNote === undefined) {
        expect(text).not.toContain('The entry also cites');
      } else {
        expect(text).toContain(expectedNote);
      }
      expectSameOnBothSurfaces(res);
    },
  );

  it('pins EMRK Art. 6, § 1 Art-fallback merge to NOR12016937 with no also-cites', async () => {
    searchLegislation
      .mockResolvedValueOnce(zeroHits())
      .mockResolvedValueOnce(page('search-brkons-emrk-article-6.json'));
    const res = await runToolContract(risLookupCitation, {
      citation: 'EMRK Art. 6, § 1',
      in_force_as_of,
    });
    expect(searchLegislation).toHaveBeenCalledTimes(2);
    expect(res.structuredContent).toMatchObject({
      found: true,
      kind: 'norm',
      record: { document_number: 'NOR12016937' },
    });
    expect((res.structuredContent as { resolution_note: string }).resolution_note).not.toContain(
      'The entry also cites',
    );
    expectSameOnBothSurfaces(res);
  });
});

describe('risLookupCitation — own-law section-first comma items and Art. N, § M guard (#197)', () => {
  const in_force_as_of = '2026-12-22';

  it('resolves "DSG Art. 2, § 28 VwGVG" → NOR40212006 (Art. 2) in 1 request naming § 28 VwGVG', async () => {
    searchLegislation.mockResolvedValue(page('search-brkons-nor40212006.json'));
    const res = await runToolContract(risLookupCitation, {
      citation: 'DSG Art. 2, § 28 VwGVG',
      in_force_as_of,
    });
    expect(searchLegislation).toHaveBeenCalledTimes(1);
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      title: 'DSG',
      sectionFrom: '2',
      sectionTo: '2',
      sectionType: 'Artikel',
    });
    expect(res.structuredContent).toMatchObject({
      found: true,
      kind: 'norm',
      record: { document_number: 'NOR40212006' },
      resolution_note: expect.stringContaining(
        'The entry also cites § 28 VwGVG — look it up as its own citation.',
      ),
    });
    expect((res.structuredContent as { resolution_note: string }).resolution_note).not.toContain(
      'DSG § 28',
    );
    expectSameOnBothSurfaces(res);

    searchLegislation.mockClear();
    searchLegislation.mockResolvedValue(zeroHits());
    const miss = await runToolContract(risLookupCitation, {
      citation: 'DSG Art. 2, § 28 VwGVG',
      in_force_as_of,
    });
    expect(searchLegislation).toHaveBeenCalledTimes(1);
    expect((miss.structuredContent as { guidance: string }).guidance).toContain(
      'The entry also cites § 28 VwGVG — look it up as its own citation.',
    );
    expectSameOnBothSurfaces(miss);
  });

  it('resolves "EMRK Art. 8, § 9 BFA-VG" → NOR12016939 in 1 request with no paragraph fallback', async () => {
    searchLegislation.mockResolvedValue(page('search-brkons-emrk-article-8.json'));
    const res = await runToolContract(risLookupCitation, {
      citation: 'EMRK Art. 8, § 9 BFA-VG',
      in_force_as_of,
    });
    expect(searchLegislation).toHaveBeenCalledTimes(1);
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      title: 'EMRK',
      sectionFrom: '8',
      sectionTo: '8',
      sectionType: 'Artikel',
    });
    expect(res.structuredContent).toMatchObject({
      found: true,
      kind: 'norm',
      record: { document_number: 'NOR12016939' },
      resolution_note: expect.stringContaining(
        'The entry also cites § 9 BFA-VG — look it up as its own citation.',
      ),
    });
    const note = (res.structuredContent as { resolution_note: string }).resolution_note;
    expect(note).not.toContain('was read as paragraph');
    expect(note).not.toContain('EMRK § 9');
    expectSameOnBothSurfaces(res);
  });

  it.each<[string, string, string, 'Artikel' | 'Paragraph', string]>([
    [
      'DSG Art. 2, § 999 VwGVG',
      'DSG',
      '2',
      'Artikel',
      'The entry also cites § 999 VwGVG — look it up as its own citation.',
    ],
    [
      'DSG Art. 2, § 28 Abs. 1 VwGVG',
      'DSG',
      '2',
      'Artikel',
      'The entry also cites § 28 Abs. 1 VwGVG — look it up as its own citation.',
    ],
    [
      'DSG Art. 2, § 28 Abs. 1 Z 2 VwGVG',
      'DSG',
      '2',
      'Artikel',
      'The entry also cites § 28 Abs. 1 Z 2 VwGVG — look it up as its own citation.',
    ],
    [
      'DSG, Art. 2, § 28 VwGVG',
      'DSG',
      '2',
      'Artikel',
      'The entry also cites § 28 VwGVG — look it up as its own citation.',
    ],
    [
      'DSG Art. 2, § 28 Abs. 1 VwGVG idgF',
      'DSG',
      '2',
      'Artikel',
      'The entry also cites § 28 Abs. 1 VwGVG idgF — look it up as its own citation.',
    ],
    [
      'DSG Art. 2, § 28 des VwGVG',
      'DSG',
      '2',
      'Artikel',
      'The entry also cites § 28 des VwGVG — look it up as its own citation.',
    ],
    [
      'DSG Art. 2, § 28 VwGVG 2014',
      'DSG',
      '2',
      'Artikel',
      'The entry also cites § 28 VwGVG 2014 — look it up as its own citation.',
    ],
    [
      'DSG Art. 2, § 28 Abs. 1 fünfter Fall VwGVG',
      'DSG',
      '2',
      'Artikel',
      'The entry also cites § 28 Abs. 1 fünfter Fall VwGVG — look it up as its own citation.',
    ],
    [
      'DSG Art. 2, § 28 VwGVG, § 29 VwGVG',
      'DSG',
      '2',
      'Artikel',
      'The entry also cites § 28 VwGVG and § 29 VwGVG — look each up as its own citation.',
    ],
    [
      'DSG Art. 2, § 28 VwGVG, § 29',
      'DSG',
      '2',
      'Artikel',
      'The entry also cites § 28 VwGVG and VwGVG § 29 — look each up as its own citation.',
    ],
    [
      'DSG Art. 2, § 28 Abs. 1 VwGVG iVm B-VG Art 9',
      'DSG',
      '2',
      'Artikel',
      'The entry also cites § 28 Abs. 1 VwGVG and B-VG Art 9 — look each up as its own citation.',
    ],
    [
      'DSG § 5, § 28 VwGVG',
      'DSG',
      '5',
      'Paragraph',
      'The entry also cites § 28 VwGVG — look it up as its own citation.',
    ],
    [
      'DSG Art. 2, Art. 8 EMRK',
      'DSG',
      '2',
      'Artikel',
      'The entry also cites Art. 8 EMRK — look it up as its own citation.',
    ],
    [
      'GGG Art. 5 § 1, § 28 VwGVG, § 29',
      'GGG',
      '1',
      'Paragraph',
      'The entry also cites § 28 VwGVG and VwGVG § 29 — look each up as its own citation.',
    ],
    [
      'DSG Art. 2, § 5 des Bundesgesetzes BGBl. Nr. 51/1991',
      'DSG',
      '2',
      'Artikel',
      'The entry also cites § 5 des Bundesgesetzes BGBl. Nr. 51/1991 — look it up as its own citation.',
    ],
    [
      'DSG Art. 2, § 5 des Bundesgesetzes vom 12. Dezember 1990, BGBl. Nr. 51/1991',
      'DSG',
      '2',
      'Artikel',
      'The entry also cites § 5 des Bundesgesetzes vom 12. Dezember 1990, BGBl. Nr. 51/1991 — look it up as its own citation.',
    ],
    [
      'DSG Art. 2, § 5 des BGBl. Nr. 51/1991',
      'DSG',
      '2',
      'Artikel',
      'The entry also cites § 5 des BGBl. Nr. 51/1991 — look it up as its own citation.',
    ],
    [
      'DSG Art. 2, § 1 e-GovG, § 2',
      'DSG',
      '2',
      'Artikel',
      'The entry also cites § 1 e-GovG and e-GovG § 2 — look each up as its own citation.',
    ],
    [
      'DSG Art. 2, § 28 VwGVG iVm B-VG Art 9, Art 10',
      'DSG',
      '2',
      'Artikel',
      'The entry also cites § 28 VwGVG, B-VG Art 9 and B-VG Art 10 — look each up as its own citation.',
    ],
    [
      'DSG Art. 2, § 28 VwGVG iVm B-VG, Art 9, Art 10',
      'DSG',
      '2',
      'Artikel',
      'The entry also cites § 28 VwGVG, B-VG Art 9 and B-VG Art 10 — look each up as its own citation.',
    ],
    [
      'DSG Art. 2, § 28 Abs. 1 VwGVG iVm § 29, § 30',
      'DSG',
      '2',
      'Artikel',
      'The entry also cites § 28 Abs. 1 VwGVG, VwGVG § 29 and VwGVG § 30 — look each up as its own citation.',
    ],
    [
      'DSG § 5, § 28 Abs. 1 VwGVG, Art. 8 EMRK, Art. 10',
      'DSG',
      '5',
      'Paragraph',
      'The entry also cites § 28 Abs. 1 VwGVG, Art. 8 EMRK and EMRK Art. 10 — look each up as its own citation.',
    ],
    [
      'ZPO § 179. DSG Art. 2, § 28 VwGVG',
      'ZPO',
      '179',
      'Paragraph',
      'The entry also cites DSG Art. 2 and § 28 VwGVG — look each up as its own citation.',
    ],
    [
      'DSG Art. 2, § 28 VwGVG. ZPO § 179',
      'DSG',
      '2',
      'Artikel',
      'The entry also cites § 28 VwGVG and ZPO § 179 — look each up as its own citation.',
    ],
  ])(
    'keeps own-law comma item split in "%s"',
    async (citation, title, section, sectionType, expectedClause) => {
      searchLegislation.mockResolvedValue(
        title === 'DSG' && section === '2'
          ? page('search-brkons-nor40212006.json')
          : title === 'GGG'
            ? page('search-brkons-ggg-section-1.json')
            : zeroHits(),
      );
      const res = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect(searchLegislation).toHaveBeenCalledTimes(1);
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
        title,
        sectionFrom: section,
        sectionTo: section,
        sectionType,
      });
      const text =
        (res.structuredContent as { guidance?: string; resolution_note?: string })
          .resolution_note ??
        (res.structuredContent as { guidance?: string }).guidance ??
        '';
      expect(text).toContain(expectedClause);
      if (citation.includes('idgF')) {
        expect(text).not.toContain('was not applied');
      }
      expectSameOnBothSurfaces(res);
    },
  );

  it('does not leak gazetteRef or versionCited onto DSG in "DSG Art. 2, § 28 Abs. 1 VwGVG, BGBl. I Nr. 33/2013" and "DSG Art. 2, § 28 VwGVG idF BGBl. I Nr. 57/2018"', async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    const withGazette = await runToolContract(risLookupCitation, {
      citation: 'DSG Art. 2, § 28 Abs. 1 VwGVG, BGBl. I Nr. 33/2013',
      in_force_as_of,
    });
    expect(searchGazette).not.toHaveBeenCalled();
    expect(searchLegislation).toHaveBeenCalledTimes(1);
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      title: 'DSG',
      sectionFrom: '2',
      sectionType: 'Artikel',
    });
    const guidance = (withGazette.structuredContent as { guidance: string }).guidance;
    expect(guidance).not.toContain('To look up the cited gazette issue directly');
    expect(guidance).toContain(
      'The entry also cites § 28 Abs. 1 VwGVG, BGBl. I Nr. 33/2013 — look it up as its own citation.',
    );
    expectSameOnBothSurfaces(withGazette);

    searchLegislation.mockClear();
    searchLegislation.mockResolvedValue(page('search-brkons-nor40212006.json'));
    const withIdf = await runToolContract(risLookupCitation, {
      citation: 'DSG Art. 2, § 28 VwGVG idF BGBl. I Nr. 57/2018',
      in_force_as_of,
    });
    expect(searchLegislation).toHaveBeenCalledTimes(1);
    const note = (withIdf.structuredContent as { resolution_note: string }).resolution_note;
    expect(note).not.toContain('was not applied');
    expect(note).toContain(
      'The entry also cites § 28 VwGVG idF BGBl. I Nr. 57/2018 — look it up as its own citation.',
    );
    expectSameOnBothSurfaces(withIdf);

    // EU first norm + own-law section-first comma item resolves offline (0 RIS calls).
    searchLegislation.mockClear();
    const euWithOwnLaw = await runToolContract(risLookupCitation, {
      citation: 'DSGVO Art. 6, § 28 VwGVG',
      in_force_as_of,
    });
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(euWithOwnLaw.structuredContent).toMatchObject({
      found: false,
      kind: 'norm',
      guidance: expect.stringContaining('EUR-Lex'),
    });
    expect((euWithOwnLaw.structuredContent as { guidance: string }).guidance).toContain(
      'The entry also cites § 28 VwGVG — look it up as its own citation.',
    );
    expectSameOnBothSurfaces(euWithOwnLaw);
  });

  it('still merges lawless ", §" forms including sub-provisions, ordinals, f/ff, version/gazette, and joiners', async () => {
    for (const [citation, title, section] of [
      ['DSG Art. 2, § 28 Abs. 1', 'DSG', '28'],
      ['GGG Art. 5, § 1', 'GGG', '1'],
      ['GGG, Art. 5, § 1', 'GGG', '1'],
      ['GGG Art. 5, § 1 Abs. 1', 'GGG', '1'],
      ['GGG Art. 5, § 1 Abs. 1 Z 1 lit. a', 'GGG', '1'],
      ['GGG Art. 5, § 1 erster Satz', 'GGG', '1'],
      ['GGG Art. 5, § 1 Abs. 1 und 2', 'GGG', '1'],
      ['GGG Art. 5, § 1 Abs. 1, Abs. 2', 'GGG', '1'],
      ['GGG Art. 5, § 1 ff', 'GGG', '1'],
      ['GGG Art. 5, § 1 f', 'GGG', '1f'],
      ['GGG Art. 5, § 1 idgF', 'GGG', '1'],
      ['GGG Art. 5, § 1 idF BGBl. I Nr. 1/2020', 'GGG', '1'],
      ['GGG Art. 5, § 1, BGBl. Nr. 501/1984', 'GGG', '1'],
      ['GGG Art. 5, § 1, § 2', 'GGG', '1'],
      ['GGG Art. 5, § 1, Art. 6', 'GGG', '1'],
      ['GGG Art. V, § 1', 'GGG', '1'],
      ['GGG Art. 5, § 1 iVm § 2', 'GGG', '1'],
      ['GGG Art. 5, § 1 iVm B-VG Art 9', 'GGG', '1'],
    ] as const) {
      searchLegislation.mockClear();
      searchLegislation.mockResolvedValue(page('search-brkons-ggg-section-1.json'));
      const res = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect(searchLegislation, citation).toHaveBeenCalledTimes(1);
      expect(searchLegislation.mock.calls[0]?.[0], citation).toMatchObject({
        title,
        sectionFrom: section,
        sectionType: 'Paragraph',
      });
      expectSameOnBothSurfaces(res);
    }

    // Incomplete/bare sub-provision keywords and lone ordinals are never mistaken for a law.
    for (const lawless of [
      'DSG Art. 2, § 28 Abs.',
      'DSG Art. 2, § 28 Satz',
      'DSG Art. 2, § 28 erster',
      'DSG Art. 2, § 28 erster und zweiter',
      'DSG Art. 2, § 28 1.',
    ]) {
      searchLegislation.mockClear();
      searchLegislation.mockResolvedValue(zeroHits());
      await lookup({ citation: lawless, in_force_as_of });
      expect(searchLegislation.mock.calls[0]?.[0], lawless).toMatchObject({
        title: 'DSG',
        sectionFrom: '28',
        sectionType: 'Paragraph',
      });
    }
  });

  it.each<[string, (n: number) => string]>([
    [
      'repeated sub-provisions after Art. 2, § 28',
      (n) => `DSG Art. 2, § 28${' Abs. 1'.repeat(Math.floor(n / 7))} VwGVG`,
    ],
    [
      'repeated numeric ordinals without noun after Art. 2, § 28',
      (n) => `DSG Art. 2, § 28${' 1.,'.repeat(Math.floor(n / 4))} 2.`,
    ],
    [
      'repeated word ordinals after Art. 2, § 28',
      (n) => `DSG Art. 2, § 28${' erster und'.repeat(Math.floor(n / 11))} zweiter`,
    ],
    [
      'repeated joiners and whitespace after Art. 2, § 28',
      (n) => `DSG Art. 2, § 28${' iVm '.repeat(Math.floor(n / 5))}VwGVG`,
    ],
    [
      'repeated und-law candidates after own-law Art. 2, § 28 VwGVG',
      (n) => `DSG Art. 2, § 28 VwGVG${' und A'.repeat(Math.floor(n / 6))}`,
    ],
    [
      'one long line after Art. 2, § 28 ending in a break',
      (n) => `DSG Art. 2, § 28${' Abs. 1'.repeat(Math.floor(n / 7))}\nVwGVG`,
    ],
    [
      'CRLF breaks throughout Art. 2, § 28 own-law item',
      (n) => `DSG Art. 2, § 28${'  \r\n'.repeat(Math.floor(n / 4))}VwGVG`,
    ],
  ])('stays linear (#197): %s', { timeout: 0 }, async (_shape, build) => {
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution(build, {}, 1_250);
  });

  it('stays linear (5k–320k, #197): long digit run after Art. 2, §', { timeout: 0 }, async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution((n) => `DSG Art. 2, § ${'2'.repeat(n)} VwGVG`, {});
  });
});

describe('risLookupCitation — non-comma second law before comma continuation (#193)', () => {
  const in_force_as_of = '2026-12-22';

  it.each<[string, string, string, 'Artikel' | 'Paragraph', string]>([
    [
      'DSG § 5 iVm B-VG Art 9, Art 10',
      'DSG',
      '5',
      'Paragraph',
      'The entry also cites B-VG Art 9 and B-VG Art 10 — look each up as its own citation.',
    ],
    [
      'GGG Art. 5, § 1 iVm B-VG Art 9, Art 10',
      'GGG',
      '1',
      'Paragraph',
      'The entry also cites B-VG Art 9 and B-VG Art 10 — look each up as its own citation.',
    ],
    [
      'DSG § 5 und B-VG Art 9, Art 10',
      'DSG',
      '5',
      'Paragraph',
      'The entry also cites B-VG Art 9 and B-VG Art 10 — look each up as its own citation.',
    ],
    [
      'DSG § 5 sowie B-VG Art 9, Art 10',
      'DSG',
      '5',
      'Paragraph',
      'The entry also cites B-VG Art 9 and B-VG Art 10 — look each up as its own citation.',
    ],
    [
      'DSG § 5 bzw. B-VG Art 9, Art 10',
      'DSG',
      '5',
      'Paragraph',
      'The entry also cites B-VG Art 9 and B-VG Art 10 — look each up as its own citation.',
    ],
    [
      'DSG § 5 i.V.m. B-VG Art 9, Art 10',
      'DSG',
      '5',
      'Paragraph',
      'The entry also cites B-VG Art 9 and B-VG Art 10 — look each up as its own citation.',
    ],
    [
      'DSG § 5 i. V. m. B-VG Art 9, Art 10',
      'DSG',
      '5',
      'Paragraph',
      'The entry also cites B-VG Art 9 and B-VG Art 10 — look each up as its own citation.',
    ],
    [
      'DSG § 5 in Verbindung mit B-VG Art 9, Art 10',
      'DSG',
      '5',
      'Paragraph',
      'The entry also cites B-VG Art 9 and B-VG Art 10 — look each up as its own citation.',
    ],
    [
      'DSG § 5 iVm StGB § 1, § 2',
      'DSG',
      '5',
      'Paragraph',
      'The entry also cites StGB § 1 and StGB § 2 — look each up as its own citation.',
    ],
    [
      'DSG § 5 iVm GewO 1994 § 1, § 2',
      'DSG',
      '5',
      'Paragraph',
      'The entry also cites GewO 1994 § 1 and GewO 1994 § 2 — look each up as its own citation.',
    ],
    [
      'DSG § 5 iVm des B-VG Art 9, Art 10',
      'DSG',
      '5',
      'Paragraph',
      'The entry also cites B-VG Art 9 and B-VG Art 10 — look each up as its own citation.',
    ],
    [
      'DSG § 5 iVm B-VG Art 9 Abs 1 Z 2, Art 10',
      'DSG',
      '5',
      'Paragraph',
      'The entry also cites B-VG Art 9 Abs 1 Z 2 and B-VG Art 10 — look each up as its own citation.',
    ],
    [
      'DSG § 5 iVm B-VG Art IX, Art X',
      'DSG',
      '5',
      'Paragraph',
      'The entry also cites B-VG Art IX and B-VG Art X — look each up as its own citation.',
    ],
    [
      'DSG § 5 iVm GGG Art 5 § 1, § 2',
      'DSG',
      '5',
      'Paragraph',
      'The entry also cites GGG Art 5 § 1 and GGG Art 5 § 2 — look each up as its own citation.',
    ],
    [
      'DSG § 5 iVm GGG Art 5, § 1, § 2',
      'DSG',
      '5',
      'Paragraph',
      'The entry also cites GGG Art 5 § 1 and GGG Art 5 § 2 — look each up as its own citation.',
    ],
    [
      'DSG § 5 iVm GGG Art. V, § 1, § 2',
      'DSG',
      '5',
      'Paragraph',
      'The entry also cites GGG Art. V § 1 and GGG Art 5 § 2 — look each up as its own citation.',
    ],
    [
      'DSG § 5 iVm B-VG Art 9, § 10',
      'DSG',
      '5',
      'Paragraph',
      'The entry also cites B-VG Art 9 § 10 — look it up as its own citation.',
    ],
    [
      'DSG § 5 iVm B-VG Art 9 Abs 1, § 10',
      'DSG',
      '5',
      'Paragraph',
      'The entry also cites B-VG Art 9 Abs 1 and B-VG § 10 — look each up as its own citation.',
    ],
    [
      'DSG § 5 iVm B-VG Art 9, § 10 VwGVG',
      'DSG',
      '5',
      'Paragraph',
      'The entry also cites B-VG Art 9 and § 10 VwGVG — look each up as its own citation.',
    ],
    [
      'DSG § 5 iVm B-VG Art 9, Art 10 iVm EMRK Art 8, Art 10',
      'DSG',
      '5',
      'Paragraph',
      'The entry also cites B-VG Art 9, B-VG Art 10, EMRK Art 8 and EMRK Art 10 — look each up as its own citation.',
    ],
    [
      'DSG § 5, § 6 iVm B-VG Art 9, Art 10',
      'DSG',
      '5',
      'Paragraph',
      'The entry also cites DSG § 6, B-VG Art 9 and B-VG Art 10 — look each up as its own citation.',
    ],
    [
      'DSG § 5 iVm § 6, § 7',
      'DSG',
      '5',
      'Paragraph',
      'The entry also cites DSG § 6 and DSG § 7 — look each up as its own citation.',
    ],
    [
      'DSG § 5 iVm Art 9 B-VG, Art 10',
      'DSG',
      '5',
      'Paragraph',
      'The entry also cites Art 9 B-VG and B-VG Art 10 — look each up as its own citation.',
    ],
    [
      'DSG § 5 iVm § 28 VwGVG, § 29',
      'DSG',
      '5',
      'Paragraph',
      'The entry also cites § 28 VwGVG and VwGVG § 29 — look each up as its own citation.',
    ],
    [
      'DSG § 5 iVm Art. 5 § 1 GGG, § 2',
      'DSG',
      '5',
      'Paragraph',
      'The entry also cites Art. 5 § 1 GGG and GGG Art 5 § 2 — look each up as its own citation.',
    ],
    [
      'ZPO § 179. DSG § 5 iVm B-VG Art 9, Art 10',
      'ZPO',
      '179',
      'Paragraph',
      'The entry also cites DSG § 5, B-VG Art 9 and B-VG Art 10 — look each up as its own citation.',
    ],
    [
      'DSG § 5 iVm B-VG Art 9, Art 10. ZPO § 179',
      'DSG',
      '5',
      'Paragraph',
      'The entry also cites B-VG Art 9, B-VG Art 10 and ZPO § 179 — look each up as its own citation.',
    ],
    [
      'DSG § 5 idgF iVm B-VG Art 9, Art 10',
      'DSG',
      '5',
      'Paragraph',
      'The entry also cites B-VG Art 9 and B-VG Art 10 — look each up as its own citation.',
    ],
    [
      'DSG § 5 Abs 1 und 2 iVm B-VG Art 9, Art 10',
      'DSG',
      '5',
      'Paragraph',
      'The entry also cites B-VG Art 9 and B-VG Art 10 — look each up as its own citation.',
    ],
    [
      'DSG § 5 iVm Gesetz über Erwerb und Verlust § 1, § 2',
      'DSG',
      '5',
      'Paragraph',
      'The entry also cites Gesetz über Erwerb und Verlust § 1 and Gesetz über Erwerb und Verlust § 2 — look each up as its own citation.',
    ],
    [
      'GGG Art. V, § 1 iVm B-VG Art IX, Art X',
      'GGG',
      '1',
      'Paragraph',
      'The entry also cites B-VG Art IX and B-VG Art X — look each up as its own citation.',
    ],
    [
      'DSG § 5 iVm B-VG Art 9 iVm EMRK Art 8, Art 10',
      'DSG',
      '5',
      'Paragraph',
      'The entry also cites B-VG Art 9, EMRK Art 8 and EMRK Art 10 — look each up as its own citation.',
    ],
    [
      'DSG § 5 iVm B-VG Art 9 iVm EMRK, Art 8, Art 10',
      'DSG',
      '5',
      'Paragraph',
      'The entry also cites B-VG Art 9, EMRK Art 8 and EMRK Art 10 — look each up as its own citation.',
    ],
    [
      'DSG § 5 iVm GGG, Art 5, § 1, § 2',
      'DSG',
      '5',
      'Paragraph',
      'The entry also cites GGG Art 5 § 1 and GGG Art 5 § 2 — look each up as its own citation.',
    ],
    [
      'DSG § 5, § 6 iVm GGG Art 5, § 1, § 2',
      'DSG',
      '5',
      'Paragraph',
      'The entry also cites DSG § 6, GGG Art 5 § 1 and GGG Art 5 § 2 — look each up as its own citation.',
    ],
    [
      'GGG Art. 5, § 1 iVm § 2, § 3',
      'GGG',
      '1',
      'Paragraph',
      'The entry also cites GGG Art 5 § 2 and GGG Art 5 § 3 — look each up as its own citation.',
    ],
    [
      'ZPO § 179. DSG § 5 iVm § 6, § 7',
      'ZPO',
      '179',
      'Paragraph',
      'The entry also cites DSG § 5, DSG § 6 and DSG § 7 — look each up as its own citation.',
    ],
  ])(
    'extracts joined norms and switches law in "%s" (hit and miss, 1 RIS request on hit)',
    async (citation, title, section, sectionType, expectedClause) => {
      const hitFixture =
        title === 'GGG'
          ? page('search-brkons-ggg-section-1.json')
          : title === 'ZPO'
            ? pageRefiled('search-brkons-celex.json', { abbreviation: 'ZPO' })
            : page('search-brkons-dsg-section-6.json');
      searchLegislation.mockResolvedValue(hitFixture);
      const hit = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect(searchLegislation).toHaveBeenCalledTimes(1);
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
        title,
        sectionFrom: section,
        sectionTo: section,
        sectionType,
      });
      expect((hit.structuredContent as { resolution_note: string }).resolution_note).toContain(
        expectedClause,
      );
      expectSameOnBothSurfaces(hit);

      searchLegislation.mockClear();
      searchLegislation.mockResolvedValue(zeroHits());
      const miss = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      // Nested Art + § heads perform 1 extra #185 Artikel fallback search on zero hits.
      expect(searchLegislation).toHaveBeenCalledTimes(title === 'GGG' ? 2 : 1);
      expect((miss.structuredContent as { guidance: string }).guidance).toContain(expectedClause);
      expectSameOnBothSurfaces(miss);
    },
  );

  it('ignores joiners inside version clauses ("MRG § 16 idF 3. WÄG Art 2 und 4. WÄG Art 3, § 17") and skips suspended-hyphen und', async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    const inVersion = await runToolContract(risLookupCitation, {
      citation: 'MRG § 16 idF 3. WÄG Art 2 und 4. WÄG Art 3, § 17',
      in_force_as_of,
    });
    expect(searchLegislation).toHaveBeenCalledTimes(1);
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      title: 'MRG',
      sectionFrom: '16',
      sectionType: 'Paragraph',
    });
    expect((inVersion.structuredContent as { guidance: string }).guidance).toContain(
      'The entry also cites MRG § 17 — look it up as its own citation.',
    );
    expectSameOnBothSurfaces(inVersion);
  });

  it('handles miss "DSG § 999 iVm B-VG Art 9, Art 10" in 1 request with clean guidance', async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    const miss = await runToolContract(risLookupCitation, {
      citation: 'DSG § 999 iVm B-VG Art 9, Art 10',
      in_force_as_of,
    });
    expect(searchLegislation).toHaveBeenCalledTimes(1);
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      title: 'DSG',
      sectionFrom: '999',
      sectionTo: '999',
      sectionType: 'Paragraph',
    });
    expect((miss.structuredContent as { guidance: string }).guidance).toContain(
      'The entry also cites B-VG Art 9 and B-VG Art 10 — look each up as its own citation.',
    );
    expectSameOnBothSurfaces(miss);
  });

  it.each<[string, (n: number) => string]>([
    [
      'repeated iVm B-VG Art 9 before comma',
      (n) => `DSG § 5${' iVm B-VG Art 9'.repeat(Math.floor(n / 15))}, Art 10`,
    ],
    ['repeated und A before comma', (n) => `DSG § 5${' und A'.repeat(Math.floor(n / 6))}, § 6`],
    [
      'repeated title-candidate words with und before § 1',
      (n) => `DSG § 5 iVm${' A und'.repeat(Math.floor(n / 6))} B § 1, § 2`,
    ],
    [
      'one long line of joined norms ending in a break',
      (n) => `DSG § 5${' iVm B-VG Art 9'.repeat(Math.floor(n / 15))}\n, Art 10`,
    ],
    [
      'CRLF breaks throughout joined norm continuation',
      (n) => `DSG § 5 iVm B-VG Art 9${'  \r\n'.repeat(Math.floor(n / 4))}, Art 10`,
    ],
  ])('stays linear (#193): %s', { timeout: 0 }, async (_shape, build) => {
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution(build, {}, 1_250);
  });

  it('stays linear (5k–320k, #193): long digit run in joined norm before comma', {
    timeout: 0,
  }, async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution((n) => `DSG § 5 iVm B-VG Art ${'9'.repeat(n)}, Art 10`, {});
  });
});

describe('risLookupCitation — ordinal-led law protection after word joiners in . -chains (Fold-in 1)', () => {
  const in_force_as_of = '2026-12-22';

  it.each<[string, string, string, string]>([
    [
      'DSG § 5 iVm 1. COVID-19-JuBG § 1',
      'DSG',
      '5',
      'The entry also cites 1. COVID-19-JuBG § 1 — look it up as its own citation.',
    ],
    [
      'DSG § 5 iVm 7. ZPMRK Art 4',
      'DSG',
      '5',
      'The entry also cites 7. ZPMRK Art 4 — look it up as its own citation.',
    ],
    [
      'DSG § 5 iVm 1. COVID-19-JuBG § 1, § 2',
      'DSG',
      '5',
      'The entry also cites 1. COVID-19-JuBG § 1 and 1. COVID-19-JuBG § 2 — look each up as its own citation.',
    ],
    [
      'DSG § 5 iVm 1. COVID-19-JuBG, § 1, § 2',
      'DSG',
      '5',
      'The entry also cites 1. COVID-19-JuBG § 1 and 1. COVID-19-JuBG § 2 — look each up as its own citation.',
    ],
    [
      'DSG § 5 iVm des 1. COVID-19-JuBG § 1, § 2',
      'DSG',
      '5',
      'The entry also cites 1. COVID-19-JuBG § 1 and 1. COVID-19-JuBG § 2 — look each up as its own citation.',
    ],
    [
      'DSG § 5 i.V.m. der 1. COVID-19-MaßnahmenV § 1, § 2',
      'DSG',
      '5',
      'The entry also cites 1. COVID-19-MaßnahmenV § 1 and 1. COVID-19-MaßnahmenV § 2 — look each up as its own citation.',
    ],
    [
      'DSG § 5 iVm dem 1. COVID-19-JuBG § 1',
      'DSG',
      '5',
      'The entry also cites 1. COVID-19-JuBG § 1 — look it up as its own citation.',
    ],
    [
      'DSG Art. 2, § 28 VwGVG iVm 1. COVID-19-JuBG § 1, § 2',
      'DSG',
      '2',
      'The entry also cites § 28 VwGVG, 1. COVID-19-JuBG § 1 and 1. COVID-19-JuBG § 2 — look each up as its own citation.',
    ],
    [
      'DSG § 5 und des 1. COVID-19-JuBG § 1, § 2',
      'DSG',
      '5',
      'The entry also cites 1. COVID-19-JuBG § 1 and 1. COVID-19-JuBG § 2 — look each up as its own citation.',
    ],
    [
      'DSG Art. 2, § 28 VwGVG und 1. COVID-19-JuBG § 1, § 2',
      'DSG',
      '2',
      'The entry also cites § 28 VwGVG, 1. COVID-19-JuBG § 1 and 1. COVID-19-JuBG § 2 — look each up as its own citation.',
    ],
    [
      'DSG § 5 a.F. und 1. COVID-19-JuBG § 1, § 2',
      'DSG',
      '5',
      'The entry also cites 1. COVID-19-JuBG § 1 and 1. COVID-19-JuBG § 2 — look each up as its own citation.',
    ],
    [
      'DSG § 5 Abs 1 lit a und 1. COVID-19-JuBG § 1',
      'DSG',
      '5',
      'The entry also cites 1. COVID-19-JuBG § 1 — look it up as its own citation.',
    ],
    [
      'ZPO § 179. DSG § 5 iVm 1. COVID-19-JuBG § 1, § 2',
      'ZPO',
      '179',
      'The entry also cites DSG § 5, 1. COVID-19-JuBG § 1 and 1. COVID-19-JuBG § 2 — look each up as its own citation.',
    ],
  ])('keeps ordinal prefix intact in "%s"', async (citation, title, section, expectedClause) => {
    searchLegislation.mockResolvedValue(zeroHits());
    const res = await runToolContract(risLookupCitation, { citation, in_force_as_of });
    expect(searchLegislation).toHaveBeenCalledTimes(1);
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      title,
      sectionFrom: section,
      sectionType: section === '2' ? 'Artikel' : 'Paragraph',
    });
    expect((res.structuredContent as { guidance: string }).guidance).toContain(expectedClause);
    expectSameOnBothSurfaces(res);
  });

  it('preserves real chain breaks before ordinal-led laws and after lit. u.', async () => {
    for (const [citation, expected] of [
      [
        'ZPO § 179. 1. COVID-19-JuBG § 1',
        'The entry also cites 1. COVID-19-JuBG § 1 — look it up as its own citation.',
      ],
      [
        'ZPO § 179 Abs 1 lit. u. ZPO § 275',
        'The entry also cites ZPO § 275 — look it up as its own citation.',
      ],
      [
        'ZPO § 179 Abs 1 lit. u. 1. COVID-19-JuBG § 1',
        'The entry also cites 1. COVID-19-JuBG § 1 — look it up as its own citation.',
      ],
    ] as const) {
      searchLegislation.mockClear();
      searchLegislation.mockResolvedValue(zeroHits());
      const res = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect(searchLegislation, citation).toHaveBeenCalledTimes(1);
      expect(searchLegislation.mock.calls[0]?.[0], citation).toMatchObject({
        title: 'ZPO',
        sectionFrom: '179',
      });
      expect((res.structuredContent as { guidance: string }).guidance, citation).toContain(
        expected,
      );
      expectSameOnBothSurfaces(res);
    }
  });

  it.each<[string, (n: number) => string]>([
    [
      'repeated joiner-ordinal runs in chain',
      (n) => `DSG § 5${' iVm 1.'.repeat(Math.floor(n / 7))} COVID-19-JuBG § 1`,
    ],
    [
      'one long line of joiner-ordinals ending in a break',
      (n) => `DSG § 5${' iVm 1.'.repeat(Math.floor(n / 7))}\nCOVID-19-JuBG § 1`,
    ],
    [
      'CRLF breaks after joiner before ordinal-led law',
      (n) => `DSG § 5 iVm${'  \r\n'.repeat(Math.floor(n / 4))}1. COVID-19-JuBG § 1`,
    ],
  ])('stays linear (Fold-in 1): %s', { timeout: 0 }, async (_shape, build) => {
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution(build, {}, 1_250);
  });

  it('stays linear (5k–320k, Fold-in 1): long digit ordinal after iVm', {
    timeout: 0,
  }, async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution((n) => `DSG § 5 iVm ${'1'.repeat(n)}. COVID-19-JuBG § 1`, {});
  });
});

describe('risLookupCitation — pre-change characterization for version clauses, act-kinds, and parenthesized aliases (#194, #195, #196)', () => {
  const in_force_as_of = '2026-12-22';

  it('pins existing version-clause, aF/nF, and bare-title invariants before #194 + Fold-in 2', async () => {
    // Existing aF/nF forms (spaced and parenthesized) on section-first, law-first, and bare laws
    for (const [citation, section] of [
      ['§ 879 ABGB aF', '879'],
      ['§ 879 ABGB nF', '879'],
      ['§ 879 ABGB (aF)', '879'],
      ['ABGB aF § 879', '879'],
      ['ABGB (nF) § 879', '879'],
      ['ABGB § 879 aF', '879'],
      ['ABGB aF', undefined],
      ['ABGB (nF)', undefined],
    ] as const) {
      searchLegislation.mockClear();
      searchLegislation.mockResolvedValue(page('search-brkons-abgb-section-879.json'));
      const res = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect(searchLegislation, citation).toHaveBeenCalledTimes(1);
      expect(searchLegislation.mock.calls[0]?.[0], citation).toMatchObject({
        title: 'ABGB',
        ...(section !== undefined && { sectionFrom: section }),
      });
      expect(
        (res.structuredContent as { resolution_note: string }).resolution_note,
        citation,
      ).toContain('The version the cite names was not applied');
      expectSameOnBothSurfaces(res);
    }

    // Provision-free title carrying "geändert durch" without a gazette stays intact
    const title =
      'Änderungsurkunden zu dem Internationalen Fernmeldevertrag geändert durch die Konferenz';
    searchLegislation.mockClear();
    searchGazette.mockClear();
    searchLegislation.mockResolvedValue(zeroHits());
    const bareTitle = await runToolContract(risLookupCitation, { citation: title, in_force_as_of });
    expect(searchGazette).not.toHaveBeenCalled();
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({ title });
    expect(bareTitle.structuredContent).toMatchObject({ found: false, kind: 'norm' });

    // Non-boundary aF/a.F. tokens stay intact without versionCited
    for (const [citation, expectedTitle, section] of [
      ['§ 879 ABGB,aFG', 'ABGB,aFG', '879'],
      ['§ 1 MaF', 'MaF', '1'],
      ['§ 1 Ma.F.', 'Ma.F', '1'],
      ['§ 1 a.F.G.', 'a.F.G', '1'],
    ] as const) {
      searchLegislation.mockClear();
      searchLegislation.mockResolvedValue(zeroHits());
      const res = await lookup({ citation, in_force_as_of });
      expect(searchLegislation.mock.calls[0]?.[0], citation).toMatchObject({
        title: expectedTitle,
        sectionFrom: section,
      });
      expect(res.guidance, citation).not.toContain('was not applied');
    }

    // Bare i.d.g.F. in . -chains splits without versionCited
    for (const [citation, expectedOther] of [
      ['ZPO § 179 i.d.g.F. ZPO § 275', 'The entry also cites ZPO § 275'],
      [
        'ZPO § 179 i.d.g.F. VwGVG § 28, BGBl. I Nr. 33/2013',
        'The entry also cites VwGVG § 28, BGBl. I Nr. 33/2013',
      ],
    ] as const) {
      searchLegislation.mockClear();
      searchLegislation.mockResolvedValue(
        pageRefiled('search-brkons-celex.json', { abbreviation: 'ZPO' }),
      );
      const res = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      const note = (res.structuredContent as { resolution_note: string }).resolution_note;
      expect(note, citation).toContain(expectedOther);
      expect(note, citation).not.toContain('was not applied');
      expectSameOnBothSurfaces(res);
    }
  });

  it('pins existing gazette chains, real-law+gazette norms, and non-alias parentheticals before #195/#196', async () => {
    // Gazette chains with "zuletzt geändert durch" stay on gazette route
    for (const [citation, expectedOther, callsGazette] of [
      [
        'BGBl. I Nr. 165/1999 zuletzt geändert durch BGBl. I Nr. 70/2024',
        'BGBl. I Nr. 70/2024 (zuletzt geändert durch)',
        true,
      ],
      [
        'ABl.Nr. 52/2006 zuletzt geändert durch BGBl. I Nr. 14/2019',
        'BGBl. I Nr. 14/2019 (zuletzt geändert durch)',
        false,
      ],
      [
        'LGBl. 6075-1 zuletzt geändert durch LGBl. Nr. 4/2020',
        'LGBl. Nr. 4/2020 (zuletzt geändert durch)',
        false,
      ],
      [
        'dRGBl. römisch eins S 807 aus 1938, zuletzt geändert durch Bundesgesetzblatt Teil eins, Nr. 46 aus 2025',
        'BGBl. I Nr. 46/2025 (zuletzt geändert durch)',
        false,
      ],
    ] as const) {
      searchGazette.mockClear();
      searchLegislation.mockClear();
      searchGazette.mockResolvedValue(page('search-bgblpdf-165-1999-part1.json'));
      const res = await lookup({ citation, in_force_as_of });
      expect(searchLegislation, citation).not.toHaveBeenCalled();
      expect(searchGazette, citation).toHaveBeenCalledTimes(callsGazette ? 1 : 0);
      expect(res.kind, citation).toBe('gazette');
      expect(res.resolution_note ?? res.guidance, citation).toContain(expectedOther);
    }

    // Real laws before a gazette stay on norm route
    for (const [citation, expectedTitle, section, sectionType, state] of [
      [
        'Art. 130 des Bundes-Verfassungsgesetzes, BGBl. Nr. 1/1930',
        'Bundes-Verfassungsgesetz',
        '130',
        'Artikel',
        undefined,
      ],
      [
        '§ 5 Anti-Doping-Bundesgesetz 2021, BGBl. I Nr. 152/2020',
        'Anti-Doping-Bundesgesetz 2021',
        '5',
        'Paragraph',
        undefined,
      ],
      [
        '§ 6 Datenschutzgesetz, BGBl. I Nr. 165/1999',
        'Datenschutzgesetz',
        '6',
        'Paragraph',
        undefined,
      ],
      ['§ 1 LVG, BGBl. Nr. 172/1966', 'LVG', '1', 'Paragraph', undefined],
      ['§ 1 S. BG, LGBl. Nr. 1/1990', 'S. BG', '1', 'Paragraph', 'salzburg'],
      [
        'Art. 7 Staatsvertrag von Wien, BGBl. Nr. 152/1955',
        'Staatsvertrag von Wien',
        '7',
        'Artikel',
        undefined,
      ],
    ] as const) {
      searchLegislation.mockClear();
      searchGazette.mockClear();
      searchLegislation.mockResolvedValue(zeroHits());
      const res = await lookup({
        citation,
        in_force_as_of,
        ...(state !== undefined && { state }),
      });
      expect(searchGazette, citation).not.toHaveBeenCalled();
      expect(searchLegislation, citation).toHaveBeenCalled();
      expect(searchLegislation.mock.calls[0]?.[0], citation).toMatchObject({
        title: expectedTitle,
        sectionFrom: section,
        sectionType,
      });
      expect(res.kind, citation).toBe('norm');
    }

    // Non-alias parentheticals and qualifiers stay unchanged
    for (const [citation, expectedTitle] of [
      [
        '§ 28 Abs. 1 Verwaltungsgerichtsverfahrensgesetz (VwGVG)',
        'Verwaltungsgerichtsverfahrensgesetz (VwGVG)',
      ],
      [
        'Art. 1 Genfer Flüchtlingskonvention (Protokoll)',
        'Genfer Flüchtlingskonvention (Protokoll)',
      ],
      [
        'Art. 1 Protokoll über die Rechtsstellung der Flüchtlinge (GFK)',
        'Protokoll über die Rechtsstellung der Flüchtlinge (GFK)',
      ],
    ] as const) {
      searchLegislation.mockClear();
      searchLegislation.mockResolvedValue(zeroHits());
      await lookup({ citation, in_force_as_of });
      expect(searchLegislation.mock.calls[0]?.[0], citation).toMatchObject({
        title: expectedTitle,
      });
    }
  });
});

describe('risLookupCitation — change clauses, noun-bridged i.d.g.F. chains, unspaced ,aF/,nF, and dotted a.F./n.F. (#194, Fold-in 2)', () => {
  const in_force_as_of = '2026-12-22';

  it.each<[string, string, string, string | undefined, string]>([
    [
      '§ 6 DSG, zuletzt geändert durch BGBl. I Nr. 70/2024',
      'search-brkons-dsg-section-6.json',
      'DSG',
      '6',
      'NOR40195902',
    ],
    [
      '§ 6 DSG zuletzt geändert durch BGBl. I Nr. 70/2024',
      'search-brkons-dsg-section-6.json',
      'DSG',
      '6',
      'NOR40195902',
    ],
    [
      '§ 6 DSG, geändert durch BGBl. I Nr. 70/2024',
      'search-brkons-dsg-section-6.json',
      'DSG',
      '6',
      'NOR40195902',
    ],
    [
      '§ 6 DSG, geaendert durch BGBl. I Nr. 70/2024',
      'search-brkons-dsg-section-6.json',
      'DSG',
      '6',
      'NOR40195902',
    ],
    [
      '§ 6 DSG, zuletzt geändert mit BGBl. I Nr. 70/2024',
      'search-brkons-dsg-section-6.json',
      'DSG',
      '6',
      'NOR40195902',
    ],
    [
      '§ 6 DSG, novelliert durch BGBl. I Nr. 70/2024',
      'search-brkons-dsg-section-6.json',
      'DSG',
      '6',
      'NOR40195902',
    ],
    [
      '§ 6 DSG, novelliert mit BGBl. I Nr. 70/2024',
      'search-brkons-dsg-section-6.json',
      'DSG',
      '6',
      'NOR40195902',
    ],
    [
      '§ 6 DSG, zuletzt geändert durch das Bundesgesetz BGBl. I Nr. 70/2024',
      'search-brkons-dsg-section-6.json',
      'DSG',
      '6',
      'NOR40195902',
    ],
    [
      '§ 6 DSG (zuletzt geändert durch BGBl. I Nr. 70/2024)',
      'search-brkons-dsg-section-6.json',
      'DSG',
      '6',
      'NOR40195902',
    ],
    [
      '§ 6 DSG, zuletzt geändert durch Bundesgesetzblatt Teil eins, Nr. 70 aus 2024',
      'search-brkons-dsg-section-6.json',
      'DSG',
      '6',
      'NOR40195902',
    ],
    [
      '§ 254 ABGB, geändert durch das 2. ErwSchG',
      'search-brkons-abgb-section-879.json',
      'ABGB',
      '254',
      'NOR12018602',
    ],
    [
      'DSG § 6, zuletzt geändert durch BGBl. I Nr. 70/2024',
      'search-brkons-dsg-section-6.json',
      'DSG',
      '6',
      'NOR40195902',
    ],
    [
      'DSG § 6 zuletzt geändert durch BGBl. I Nr. 70/2024',
      'search-brkons-dsg-section-6.json',
      'DSG',
      '6',
      'NOR40195902',
    ],
    [
      'DSG § 6, (zuletzt geändert durch BGBl. I Nr. 70/2024)',
      'search-brkons-dsg-section-6.json',
      'DSG',
      '6',
      'NOR40195902',
    ],
    [
      'DSG zuletzt geändert durch BGBl. I Nr. 70/2024 § 6',
      'search-brkons-dsg-section-6.json',
      'DSG',
      '6',
      'NOR40195902',
    ],
    [
      'DSG, zuletzt geändert durch BGBl. I Nr. 70/2024',
      'search-brkons-dsg-section-6.json',
      'DSG',
      undefined,
      'NOR40195902',
    ],
    [
      'DSG (zuletzt geändert durch BGBl. I Nr. 70/2024)',
      'search-brkons-dsg-section-6.json',
      'DSG',
      undefined,
      'NOR40195902',
    ],
    [
      '§ 6 DSG, BGBl. I Nr. 165/1999, zuletzt geändert durch BGBl. I Nr. 70/2024',
      'search-brkons-dsg-section-6.json',
      'DSG',
      '6',
      'NOR40195902',
    ],
    [
      'DSG § 6, BGBl. I Nr. 165/1999, zuletzt geändert durch BGBl. I Nr. 70/2024',
      'search-brkons-dsg-section-6.json',
      'DSG',
      '6',
      'NOR40195902',
    ],
  ])(
    'strips change clause in "%s" → %s (%s) in 1 request with version-not-applied note',
    async (citation, fixture, title, section, docNum) => {
      searchLegislation.mockResolvedValue(page(fixture));
      const res = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect(searchGazette).not.toHaveBeenCalled();
      expect(searchLegislation).toHaveBeenCalledTimes(1);
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
        application: 'BrKons',
        title,
        ...(section !== undefined && {
          sectionFrom: section,
          sectionTo: section,
          sectionType: 'Paragraph',
        }),
      });
      if (section === undefined) {
        expect(searchLegislation.mock.calls[0]?.[0]).not.toHaveProperty('sectionFrom');
      }
      expect(res.structuredContent).toMatchObject({
        found: true,
        kind: 'norm',
        record: { document_number: docNum },
        resolution_note: expect.stringContaining('The version the cite names was not applied'),
      });
      expectSameOnBothSurfaces(res);
    },
  );

  it('on miss after base gazette + change clause, offers only the base gazette (never the amending one)', async () => {
    for (const citation of [
      '§ 999 DSG, BGBl. I Nr. 165/1999, zuletzt geändert durch BGBl. I Nr. 70/2024',
      'DSG § 999, BGBl. I Nr. 165/1999, zuletzt geändert durch BGBl. I Nr. 70/2024',
    ]) {
      searchLegislation.mockClear();
      searchGazette.mockClear();
      searchLegislation.mockResolvedValue(zeroHits());
      const res = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect(searchGazette, citation).not.toHaveBeenCalled();
      expect(searchLegislation, citation).toHaveBeenCalledTimes(1);
      expect(searchLegislation.mock.calls[0]?.[0], citation).toMatchObject({
        title: 'DSG',
        sectionFrom: '999',
      });
      const guidance = (res.structuredContent as { guidance: string }).guidance;
      expect(guidance, citation).toContain('citation: "BGBl. I Nr. 165/1999"');
      expect(guidance, citation).not.toContain('70/2024');
      expectSameOnBothSurfaces(res);
    }

    // Without a base gazette, a change-clause miss offers no gazette at all.
    searchLegislation.mockClear();
    searchLegislation.mockResolvedValue(zeroHits());
    const noBase = await runToolContract(risLookupCitation, {
      citation: '§ 999 DSG, zuletzt geändert durch BGBl. I Nr. 70/2024',
      in_force_as_of,
    });
    expect((noBase.structuredContent as { guidance: string }).guidance).not.toContain('70/2024');
    expectSameOnBothSurfaces(noBase);
  });

  it('preserves change-clause negative controls (gazette chains, amending-act Roman Artikel, provision-free titles)', async () => {
    searchGazette.mockResolvedValue(zeroHits());
    const amendingArtikel = await lookup({
      citation: 'AngG zuletzt geändert durch das BG 3.7.1975 BGBl 1975/418 ArtII Abs1',
      in_force_as_of,
    });
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(searchGazette).toHaveBeenCalledTimes(1);
    expect(searchGazette.mock.calls[0]?.[0]).toEqual({
      application: 'BgblPdf',
      number: '418/1975',
    });
    expect(amendingArtikel.kind).toBe('gazette');

    for (const [citation, expectedOther, callsGazette] of [
      [
        'BGBl. I Nr. 165/1999 zuletzt geändert durch BGBl. I Nr. 70/2024',
        'BGBl. I Nr. 70/2024 (zuletzt geändert durch)',
        true,
      ],
      [
        'ABl.Nr. 52/2006 zuletzt geändert durch BGBl. I Nr. 14/2019',
        'BGBl. I Nr. 14/2019 (zuletzt geändert durch)',
        false,
      ],
      [
        'LGBl. 6075-1 zuletzt geändert durch LGBl. Nr. 4/2020',
        'LGBl. Nr. 4/2020 (zuletzt geändert durch)',
        false,
      ],
      [
        'dRGBl. römisch eins S 807 aus 1938, zuletzt geändert durch Bundesgesetzblatt Teil eins, Nr. 46 aus 2025',
        'BGBl. I Nr. 46/2025 (zuletzt geändert durch)',
        false,
      ],
    ] as const) {
      searchGazette.mockClear();
      searchLegislation.mockClear();
      searchGazette.mockResolvedValue(page('search-bgblpdf-165-1999-part1.json'));
      const res = await lookup({ citation, in_force_as_of });
      expect(searchLegislation, citation).not.toHaveBeenCalled();
      expect(searchGazette, citation).toHaveBeenCalledTimes(callsGazette ? 1 : 0);
      expect(res.kind, citation).toBe('gazette');
      expect(res.resolution_note ?? res.guidance, citation).toContain(expectedOther);
    }

    const title =
      'Änderungsurkunden zu dem Internationalen Fernmeldevertrag geändert durch die Konferenz';
    searchLegislation.mockClear();
    searchGazette.mockClear();
    searchLegislation.mockResolvedValue(
      pageRefiled('search-brkons-celex.json', { shortTitle: title }),
    );
    const bare = await runToolContract(risLookupCitation, { citation: title, in_force_as_of });
    expect(searchGazette).not.toHaveBeenCalled();
    expect(searchLegislation).toHaveBeenCalledTimes(1);
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({ title });
    expect((bare.structuredContent as { resolution_note: string }).resolution_note).not.toContain(
      'was not applied',
    );
  });

  it.each([
    'ZPO § 179 i.d.g.F. des Bundesgesetzes BGBl. I Nr. 86/2026. ZPO § 275',
    'ZPO § 179 idgF. des Bundesgesetzes BGBl. I Nr. 86/2026. ZPO § 275',
    'ZPO § 179 i.d.j.g.F. des Bundesgesetzes BGBl. I Nr. 86/2026. ZPO § 275',
    'ZPO § 179 idjgF. des Bundesgesetzes BGBl. I Nr. 86/2026. ZPO § 275',
    'ZPO § 179 i. d. g. F. des Bundesgesetzes BGBl. I Nr. 86/2026. ZPO § 275',
    'ZPO § 179 i.d.g.F. der Verordnung BGBl. II Nr. 86/2026. ZPO § 275',
    'ZPO § 179 i.d.g.F. der Novelle BGBl. I Nr. 86/2026. ZPO § 275',
    'ZPO § 179 i.d.g.F. des Gesetzes LGBl. Nr. 4/2020. ZPO § 275',
    'ZPO § 179 i.d.g.F. der Kundmachung BGBl. I Nr. 86/2026. ZPO § 275',
    'ZPO § 179 i.d.g.F. des BG BGBl. I Nr. 86/2026. ZPO § 275',
    'ZPO § 179 i.d.g.F. des BG. vom 3.7.1975, BGBl. Nr. 418/1975. ZPO § 275',
    'ZPO § 179 i.d.g.F. des Bundesgesetzes vom 12. Dezember 1990, BGBl. Nr. 51/1991. ZPO § 275',
    'ZPO § 179 zuletzt geändert durch das 3. WÄG. ZPO § 275',
    'ZPO § 179 zuletzt geändert durch die 3. Novelle. ZPO § 275',
  ])('protects noun-bridged i.d.g.F. / change-clause dot in "%s"', async (citation) => {
    searchLegislation.mockResolvedValue(
      pageRefiled('search-brkons-celex.json', { abbreviation: 'ZPO' }),
    );
    const res = await runToolContract(risLookupCitation, { citation, in_force_as_of });
    expect(searchLegislation).toHaveBeenCalledTimes(1);
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      title: 'ZPO',
      sectionFrom: '179',
      sectionTo: '179',
    });
    const note = (res.structuredContent as { resolution_note: string }).resolution_note;
    expect(note).toContain('The version the cite names was not applied');
    expect(note).toContain('The entry also cites ZPO § 275 — look it up as its own citation.');
    expectSameOnBothSurfaces(res);
  });

  it('keeps splitting bare i.d.g.F. in . -chains without versionCited', async () => {
    for (const [citation, expected] of [
      [
        'ZPO § 179 i.d.g.F. ZPO § 275',
        'The entry also cites ZPO § 275 — look it up as its own citation.',
      ],
      [
        'ZPO § 179 i.d.g.F. VwGVG § 28, BGBl. I Nr. 33/2013',
        'The entry also cites VwGVG § 28, BGBl. I Nr. 33/2013 — look it up as its own citation.',
      ],
    ] as const) {
      searchLegislation.mockClear();
      searchLegislation.mockResolvedValue(
        pageRefiled('search-brkons-celex.json', { abbreviation: 'ZPO' }),
      );
      const res = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      const note = (res.structuredContent as { resolution_note: string }).resolution_note;
      expect(note, citation).toContain(expected);
      expect(note, citation).not.toContain('was not applied');
      expectSameOnBothSurfaces(res);
    }
  });

  it.each<[string, string | undefined]>([
    ['§ 879 ABGB,aF', '879'],
    ['§ 879 ABGB,nF', '879'],
    ['§ 879 Abs. 1 ABGB,aF', '879'],
    ['§ 879 ABGB a.F.', '879'],
    ['§ 879 ABGB,a.F.', '879'],
    ['§ 879 ABGB (a.F.)', '879'],
    ['§ 879 ABGB n.F.', '879'],
    ['§ 879 ABGB,n.F.', '879'],
    ['§ 879 ABGB (n.F.)', '879'],
    ['§ 879 ABGB a. F.', '879'],
    ['§ 879 ABGB (a. F.)', '879'],
    ['§ 879 ABGB n. F.', '879'],
    ['§ 879 Abs. 1 ABGB a.F.', '879'],
    ['§ 879 Abs. 1 ABGB a. F.', '879'],
    ['ABGB,aF § 879', '879'],
    ['ABGB § 879,aF', '879'],
    ['ABGB,nF § 879', '879'],
    ['ABGB § 879,nF', '879'],
    ['ABGB a.F. § 879', '879'],
    ['ABGB,a.F. § 879', '879'],
    ['ABGB (a.F.) § 879', '879'],
    ['ABGB § 879 a.F.', '879'],
    ['ABGB § 879,a.F.', '879'],
    ['ABGB § 879 (a.F.)', '879'],
    ['ABGB a. F. § 879', '879'],
    ['ABGB § 879 a. F.', '879'],
    ['ABGB § 879,a. F.', '879'],
    ['ABGB,aF', undefined],
    ['ABGB,nF', undefined],
    ['ABGB a.F.', undefined],
    ['ABGB,a.F.', undefined],
    ['ABGB (a.F.)', undefined],
    ['ABGB n.F.', undefined],
    ['ABGB a. F.', undefined],
  ])(
    'strips unspaced/dotted aF/nF in "%s" → ABGB (%s) with version-not-applied note',
    async (citation, section) => {
      searchLegislation.mockResolvedValue(page('search-brkons-abgb-section-879.json'));
      const res = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect(searchGazette).not.toHaveBeenCalled();
      expect(searchLegislation).toHaveBeenCalledTimes(1);
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
        application: 'BrKons',
        title: 'ABGB',
        ...(section !== undefined && {
          sectionFrom: section,
          sectionTo: section,
          sectionType: 'Paragraph',
        }),
      });
      if (section === undefined) {
        expect(searchLegislation.mock.calls[0]?.[0]).not.toHaveProperty('sectionFrom');
      }
      expect(res.structuredContent).toMatchObject({
        found: true,
        kind: 'norm',
        record: { document_number: 'NOR12018602' },
        resolution_note: expect.stringContaining('The version the cite names was not applied'),
      });
      expectSameOnBothSurfaces(res);
    },
  );

  it('handles dotted and spaced a.F. / n.F. in . -chains and preserves non-boundary negative controls', async () => {
    for (const citation of [
      'ZPO § 179 a.F. ZPO § 275',
      'ZPO § 179,a.F. ZPO § 275',
      'ZPO § 179 n.F. ZPO § 275',
      'ZPO § 179 a. F. ZPO § 275',
      'ZPO § 179,a. F. ZPO § 275',
    ]) {
      searchLegislation.mockClear();
      searchLegislation.mockResolvedValue(
        pageRefiled('search-brkons-celex.json', { abbreviation: 'ZPO' }),
      );
      const res = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect(searchLegislation, citation).toHaveBeenCalledTimes(1);
      expect(searchLegislation.mock.calls[0]?.[0], citation).toMatchObject({
        title: 'ZPO',
        sectionFrom: '179',
      });
      const note = (res.structuredContent as { resolution_note: string }).resolution_note;
      expect(note, citation).toContain('The version the cite names was not applied');
      expect(note, citation).toContain(
        'The entry also cites ZPO § 275 — look it up as its own citation.',
      );
      expectSameOnBothSurfaces(res);
    }

    for (const [citation, expectedTitle, section] of [
      ['§ 879 ABGB,aFG', 'ABGB,aFG', '879'],
      ['§ 1 MaF', 'MaF', '1'],
      ['§ 1 Ma.F.', 'Ma.F', '1'],
      ['§ 1 a.F.G.', 'a.F.G', '1'],
      ['§ 1 a. F.G.', 'a. F.G', '1'],
    ] as const) {
      searchLegislation.mockClear();
      searchLegislation.mockResolvedValue(zeroHits());
      const res = await lookup({ citation, in_force_as_of });
      expect(searchLegislation, citation).toHaveBeenCalledTimes(1);
      expect(searchLegislation.mock.calls[0]?.[0], citation).toMatchObject({
        title: expectedTitle,
        sectionFrom: section,
      });
      expect(res.guidance, citation).not.toContain('was not applied');
    }

    // Comma-tail non-boundary suffix after provision stays unreadable (0 RIS calls).
    searchLegislation.mockClear();
    const badComma = await runToolContract(risLookupCitation, {
      citation: 'ABGB § 879,aFG',
      in_force_as_of,
    });
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(badComma.structuredContent).toMatchObject({
      found: false,
      kind: 'norm',
      guidance: expect.stringContaining('Could not read a norm citation'),
    });

    // lit. a. before a real law starting with F still splits cleanly.
    searchLegislation.mockClear();
    searchLegislation.mockResolvedValue(
      pageRefiled('search-brkons-celex.json', { abbreviation: 'ZPO' }),
    );
    const litAFbg = await runToolContract(risLookupCitation, {
      citation: 'ZPO § 179 Abs. 1 lit. a. FBG § 1',
      in_force_as_of,
    });
    const note = (litAFbg.structuredContent as { resolution_note: string }).resolution_note;
    expect(note).toContain('The entry also cites FBG § 1 — look it up as its own citation.');
    expect(note).not.toContain('was not applied');
  });

  it.each<[string, (n: number) => string]>([
    [
      'repeated "zuletzt geändert durch " before section',
      (n) => `DSG ${'zuletzt geändert durch '.repeat(Math.floor(n / 23))}§ 6`,
    ],
    [
      'repeated "i.d.g.F. des Bundesgesetzes " in chain',
      (n) => `ZPO § 179 ${'i.d.g.F. des Bundesgesetzes '.repeat(Math.floor(n / 28))}ZPO § 275`,
    ],
    ['repeated ",aF" runs after law', (n) => `§ 879 ABGB${',aF'.repeat(Math.floor(n / 3))}`],
    ['repeated " a.F." runs after law', (n) => `§ 879 ABGB${' a.F.'.repeat(Math.floor(n / 5))}`],
    [
      'repeated " a. F." runs in chain',
      (n) => `ZPO § 179${' a. F.'.repeat(Math.floor(n / 6))} ZPO § 275`,
    ],
    [
      'one long line of change clauses ending in a break',
      (n) =>
        `§ 6 DSG${', zuletzt geändert durch '.repeat(Math.floor(n / 25))}\nBGBl. I Nr. 70/2024`,
    ],
    [
      'CRLF breaks throughout change clause and noun-bridged i.d.g.F.',
      (n) =>
        `ZPO § 179 i.d.g.F.${'  \r\n'.repeat(Math.floor(n / 4))}des Bundesgesetzes BGBl. I Nr. 86/2026. ZPO § 275`,
    ],
  ])('stays linear (#194, Fold-in 2): %s', { timeout: 0 }, async (_shape, build) => {
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution(build, {}, 1_250);
  });

  it('stays linear (5k–320k, #194): ordinal digit run after "zuletzt geändert durch das "', {
    timeout: 0,
  }, async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution(
      (n) => `ZPO § 179 zuletzt geändert durch das ${'1'.repeat(n)}. WÄG. ZPO § 275`,
      {},
    );
  });
});

describe('risLookupCitation — provision identified by its original gazette (#201)', () => {
  const in_force_as_of = '2026-12-22';
  const citation = '§ 28 des Bundesgesetzes BGBl. I Nr. 33/2013';
  const source = page('search-brkons-vwgvg-section-28.json');
  const gazette = page('search-bgblauth-33-2013-part1.json');
  const [original] = source.hits;
  if (original?.metadata.controller !== 'Bundesrecht') throw new Error('Expected federal law');
  const metadata = original.metadata;

  it.each([
    'der Verordnung',
    'VO',
    'Kdm.',
    'des Landesgesetzes',
    'BVG',
    'des Staatsvertrages',
    'des Beschlusses',
  ])('refuses a conflicting act kind or jurisdiction for %s on both routes', async (kind) => {
    searchLegislation.mockResolvedValue(source);
    searchGazette.mockResolvedValue(gazette);
    const args = { citation: `§ 28 ${kind} BGBl. I Nr. 33/2013`, in_force_as_of };
    const auto = await runToolContract(risLookupCitation, args);
    const forced = await runToolContract(risLookupCitation, { ...args, kind: 'norm' });
    expect(auto.structuredContent).toMatchObject({ found: true, kind: 'gazette' });
    expect(forced.structuredContent).toMatchObject({
      found: false,
      kind: 'norm',
      guidance: expect.stringContaining('citation: "BGBl. I Nr. 33/2013"'),
    });
    for (const result of [auto, forced]) {
      expect(contentText(result)).toContain('conflicts');
      expectSameOnBothSurfaces(result);
    }
  });

  it.each(['vom 12. Dezember 2012', 'v. 12.12.12', '12.12.2012'])(
    'discloses an unchecked enactment date %s and an unused state',
    async (date) => {
      searchLegislation.mockResolvedValue(source);
      const res = await runToolContract(risLookupCitation, {
        citation: `§ 28 des Bundesgesetzes ${date}, BGBl. I Nr. 33/2013`,
        state: 'wien',
        in_force_as_of,
      });
      expect(res.structuredContent).toMatchObject({ found: true, kind: 'norm' });
      const text = readCommonMark(contentText(res));
      expect(text).toContain('enactment date');
      expect(text).toContain('state wien was not applied');
      expectSameOnBothSurfaces(res);
    },
  );

  it.each(['B', undefined])('discloses an unverified act type from RIS (%s)', async (normType) => {
    searchLegislation.mockResolvedValue({
      ...source,
      hits: [{ ...original, metadata: { ...metadata, normType } }],
    });
    const res = await runToolContract(risLookupCitation, { citation, in_force_as_of });
    expect(res.structuredContent).toMatchObject({
      found: true,
      kind: 'norm',
      resolution_note: expect.stringContaining('act type could not be verified'),
    });
    expectSameOnBothSurfaces(res);
  });

  it.each([
    [`${citation} und § 29`, 'Bundesgesetz § 29 BGBl. I Nr. 33/2013'],
    ['BG § 28 BGBl. I Nr. 33/2013 iVm § 29', 'BG § 29 BGBl. I Nr. 33/2013'],
    ['BG § 28, § 29, § 30 BGBl. I Nr. 33/2013', 'BG § 29 BGBl. I Nr. 33/2013'],
    [
      `${citation} idF BGBl. I Nr. 57/2018 iVm § 29, § 6 DSG, § 7`,
      'Bundesgesetz § 29 BGBl. I Nr. 33/2013',
    ],
  ])('keeps the original gazette on inherited provisions in %s', async (cite, next) => {
    searchLegislation.mockResolvedValue(source);
    const res = await runToolContract(risLookupCitation, { citation: cite, in_force_as_of });
    expect(res.structuredContent).toMatchObject({
      found: true,
      kind: 'norm',
      resolution_note: expect.stringContaining(next),
    });
    const text = readCommonMark(contentText(res));
    expect(text).not.toContain('33/2013 BGBl.');
    if (cite.includes('DSG')) {
      expect(text).toContain('DSG § 7');
      expect(text).not.toContain('DSG § 7 BGBl.');
      expect(text).toContain('57/2018');
    }
    expectSameOnBothSurfaces(res);
  });

  it('keeps forced gazettes and provision-free and unnamed gazette citations on the gazette route', async () => {
    searchGazette.mockResolvedValue(gazette);
    for (const args of [
      { citation, kind: 'gazette' as const },
      { citation: 'BGBl. I Nr. 33/2013 Art. 1' },
      { citation: '§ 1 BGBl. I Nr. 33/2013' },
      { citation: 'Art. 1 des BGBl. I Nr. 33/2013' },
    ]) {
      const response = await runToolContract(risLookupCitation, args);
      expect(response.structuredContent).toMatchObject({
        kind: 'gazette',
        found: true,
        record: { document_number: 'BGBLA_2013_I_33' },
      });
      expectSameOnBothSurfaces(response);
    }
    expect(searchLegislation).not.toHaveBeenCalled();
  });

  it.each(['auto', 'norm'] as const)(
    'selects the original over an amended provision under %s',
    async (kind) => {
      const amended = {
        ...original,
        documentNumber: 'NOR40147885',
        metadata: {
          ...metadata,
          lawId: '10000245',
          originalGazette: 'BGBl. Nr. 85/1953',
          originalGazetteNumber: '85/1953',
          latestChangeGazette: 'BGBl. I Nr. 33/2013',
        },
      };
      searchLegislation.mockResolvedValue({ ...source, hits: [amended, original], total: 2 });
      searchGazette.mockResolvedValue(gazette);
      const res = await runToolContract(risLookupCitation, {
        citation: `${citation} idF BGBl. I Nr. 57/2018 iVm § 6 DSG`,
        kind,
        in_force_as_of,
      });
      expect(res.structuredContent).toMatchObject({
        kind: 'norm',
        found: true,
        record: { document_number: 'NOR40196850', original_gazette: 'BGBl. I Nr. 33/2013' },
      });
      const note = (res.structuredContent as { resolution_note: string }).resolution_note;
      for (const phrase of ['§ 28', '33/2013', '§ 6 DSG', '57/2018', 'was not applied'])
        expect(note).toContain(phrase);
      expect(searchLegislation.mock.calls[0]?.[0]).toEqual({
        application: 'BrKons',
        gazetteNumber: '33/2013',
        inForceAsOf: in_force_as_of,
        pageSize: 100,
        sectionFrom: '28',
        sectionTo: '28',
        sectionType: 'Paragraph',
      });
      expect(searchGazette).not.toHaveBeenCalled();
      expectSameOnBothSurfaces(res);
    },
  );

  it.each([
    [
      'ArtCXXX des Bundesverfassungsgesetzes BGBl Nr 1/1930',
      'search-brkons-bvg-article-130.json',
      'NOR40211956',
    ],
    [
      'Paragraph 28, des Bundesgesetzes Bundesgesetzblatt Teil eins, Nr. 33 aus 2013',
      'search-brkons-vwgvg-section-28.json',
      'NOR40196850',
    ],
    ['BG § 28, § 29 BGBl I 2013/33', 'search-brkons-vwgvg-section-28.json', 'NOR40196850'],
    ['§ 6 BG BGBl I 165/1999', 'search-brkons-dsg-section-6.json', 'NOR40195902'],
    [
      '§ 5 des Gesetzes LGBlStmk. Nr. 59/1995',
      'search-lrkons-stmk-baug-section-5.json',
      'LST40001048',
    ],
  ] as const)('matches %s', async (cite, file, id) => {
    searchLegislation.mockResolvedValue(page(file));
    searchGazette.mockResolvedValue(zeroHits());
    const result = await runToolContract(risLookupCitation, { citation: cite, in_force_as_of });
    expect(result.structuredContent).toMatchObject({
      found: true,
      kind: 'norm',
      record: { document_number: id },
    });
    expect(searchGazette).not.toHaveBeenCalled();
    expectSameOnBothSurfaces(result);
  });

  it.each([
    [
      'more than one original',
      {
        ...source,
        total: 2,
        hits: [
          original,
          { ...original, documentNumber: 'second', metadata: { ...metadata, lawId: 'other' } },
        ],
      },
    ],
    ['unread matches', { ...source, total: 101 }],
    [
      'another part',
      {
        ...source,
        hits: [{ ...original, metadata: { ...metadata, originalGazette: 'BGBl. II Nr. 33/2013' } }],
      },
    ],
    [
      'lettered neighbor',
      { ...source, hits: [{ ...original, metadata: { ...metadata, sectionLabel: '§ 28a' } }] },
    ],
    [
      'no original publication',
      { ...source, hits: [{ ...original, metadata: { ...metadata, originalGazette: undefined } }] },
    ],
    [
      'not in force',
      { ...source, hits: [{ ...original, metadata: { ...metadata, inForceUntil: '2018-01-01' } }] },
    ],
    ['no matches', zeroHits()],
  ] as const)('discloses an unresolved provision and the rest on %s', async (_why, result) => {
    searchLegislation.mockResolvedValue(result);
    searchGazette.mockResolvedValue(gazette);
    const input = { citation: `${citation}, § 6 DSG`, in_force_as_of };
    const auto = await runToolContract(risLookupCitation, input);
    expect(auto.structuredContent).toMatchObject({
      kind: 'gazette',
      found: true,
      record: { document_number: 'BGBLA_2013_I_33' },
    });
    const forced = await runToolContract(risLookupCitation, { ...input, kind: 'norm' });
    expect(forced.structuredContent).toMatchObject({
      kind: 'norm',
      found: false,
      guidance: expect.stringContaining('citation: "BGBl. I Nr. 33/2013"'),
    });
    expect(searchGazette).toHaveBeenCalledTimes(1);
    for (const r of [auto, forced]) {
      const text = contentText(r);
      expect(text).toContain('§ 28');
      expect(text).toContain('§ 6 DSG');
      expectSameOnBothSurfaces(r);
    }
  });

  it('does not invent state scope, even for forced norm lookups', async () => {
    const res = await runToolContract(risLookupCitation, {
      citation: '§ 5 des Landesgesetzes LGBl. Nr. 59/1995',
      kind: 'norm',
    });
    expect(res.structuredContent).toMatchObject({
      found: false,
      guidance: expect.stringContaining('and a state hint'),
    });
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(searchGazette).not.toHaveBeenCalled();
    expectSameOnBothSurfaces(res);
  });

  it('keeps a rejected or failed provision check distinct from a negative result', async () => {
    searchLegislation
      .mockRejectedValueOnce(validationError('Invalid section'))
      .mockRejectedValueOnce(timeout('Unavailable'));
    searchGazette.mockResolvedValue(gazette);
    for (const phrase of ['filter was rejected', 'did not answer in time']) {
      const res = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect(res.structuredContent).toMatchObject({
        found: true,
        kind: 'gazette',
        resolution_note: expect.stringContaining(phrase),
      });
      expectSameOnBothSurfaces(res);
    }
    expect(searchGazette.mock.calls[1]?.[2]).toBe(searchLegislation.mock.calls[1]?.[2]);
    expect(searchLegislation.mock.calls[1]?.[2]).toMatchObject({ firstSearchReserveMs: 8000 });
  });
});

describe('risLookupCitation — generic act-kind words never become title filters (#195, #201)', () => {
  const in_force_as_of = '2026-12-22';

  it.each<[string, Record<string, unknown>, string | undefined]>([
    [
      '§ 5 des Bundesgesetzes BGBl. Nr. 51/1991',
      { application: 'BgblPdf', number: '51/1991' },
      undefined,
    ],
    [
      'Art. II des Bundesgesetzes BGBl. I Nr. 136/2001',
      { application: 'BgblPdf', number: '136/2001', part: 'part1' },
      undefined,
    ],
    [
      '§ 2 der Verordnung BGBl. II Nr. 459/2006',
      { application: 'BgblAuth', number: '459/2006', part: 'part2' },
      undefined,
    ],
    ['§ 1 BG BGBl 1985/104', { application: 'BgblPdf', number: '104/1985' }, undefined],
    ['BG § 1 BGBl 1985/104', { application: 'BgblPdf', number: '104/1985' }, undefined],
    [
      '§ 5 des Gesetzes LGBl. Nr. 59/1995',
      { application: 'LgblAuth', number: '59/1995', state: 'steiermark' },
      'steiermark',
    ],
    [
      '§ 5 des Bundesgesetzes vom 12.12.1990, BGBl. Nr. 51/1991',
      { application: 'BgblPdf', number: '51/1991' },
      undefined,
    ],
    [
      '§ 5 des Bundesgesetzes vom 12. Dezember 1990, BGBl. Nr. 51/1991',
      { application: 'BgblPdf', number: '51/1991' },
      undefined,
    ],
    [
      '§ 1 BG vom 3.7.1975, BGBl. Nr. 418/1975',
      { application: 'BgblPdf', number: '418/1975' },
      undefined,
    ],
    [
      '§ 2 der Verordnung vom 7. März 1985, BGBl. Nr. 100/1985',
      { application: 'BgblPdf', number: '100/1985' },
      undefined,
    ],
    [
      '§ 2 der Verordnung vom 7. Jänner 1985, BGBl. Nr. 100/1985',
      { application: 'BgblPdf', number: '100/1985' },
      undefined,
    ],
    [
      '§ 2 der Verordnung vom 7. Feber 1985, BGBl. Nr. 100/1985',
      { application: 'BgblPdf', number: '100/1985' },
      undefined,
    ],
    [
      '§ 5 des Landesgesetzes LGBl. Nr. 59/1995',
      { application: 'LgblAuth', number: '59/1995', state: 'steiermark' },
      'steiermark',
    ],
    [
      'Art. 1 des Bundesverfassungsgesetzes BGBl. I Nr. 2/2008',
      { application: 'BgblAuth', number: '2/2008', part: 'part1' },
      undefined,
    ],
    [
      'Art. 1 des Verfassungsgesetzes BGBl. Nr. 100/1960',
      { application: 'BgblPdf', number: '100/1960' },
      undefined,
    ],
    [
      'Art. 1 des Landesverfassungsgesetzes LGBl. Nr. 59/1995',
      { application: 'LgblAuth', number: '59/1995', state: 'steiermark' },
      'steiermark',
    ],
    [
      '§ 1 der Kundmachung BGBl. I Nr. 50/2020',
      { application: 'BgblAuth', number: '50/2020', part: 'part1' },
      undefined,
    ],
    [
      '§ 1 der Novelle BGBl. I Nr. 70/2024',
      { application: 'BgblAuth', number: '70/2024', part: 'part1' },
      undefined,
    ],
    [
      'Art. 1 des Staatsvertrages BGBl. III Nr. 10/2020',
      { application: 'BgblAuth', number: '10/2020', part: 'part3' },
      undefined,
    ],
    [
      'Art. 1 des Übereinkommens BGBl. III Nr. 10/2020',
      { application: 'BgblAuth', number: '10/2020', part: 'part3' },
      undefined,
    ],
    [
      'Art. 1 des Uebereinkommens BGBl. III Nr. 10/2020',
      { application: 'BgblAuth', number: '10/2020', part: 'part3' },
      undefined,
    ],
    [
      'Art. 1 des Abkommens BGBl. III Nr. 10/2020',
      { application: 'BgblAuth', number: '10/2020', part: 'part3' },
      undefined,
    ],
    [
      '§ 1 des Beschlusses BGBl. III Nr. 10/2020',
      { application: 'BgblAuth', number: '10/2020', part: 'part3' },
      undefined,
    ],
    [
      '§ 1 Beschluß BGBl. III Nr. 10/2020',
      { application: 'BgblAuth', number: '10/2020', part: 'part3' },
      undefined,
    ],
    [
      '§ 1 BVG BGBl. I Nr. 2/2008',
      { application: 'BgblAuth', number: '2/2008', part: 'part1' },
      undefined,
    ],
    [
      '§ 1 LG LGBl. Nr. 59/1995',
      { application: 'LgblAuth', number: '59/1995', state: 'steiermark' },
      'steiermark',
    ],
    ['§ 5 Abs. 1 G BGBl. Nr. 51/1991', { application: 'BgblPdf', number: '51/1991' }, undefined],
    [
      '§ 2 Abs. 1 V BGBl. II Nr. 459/2006',
      { application: 'BgblAuth', number: '459/2006', part: 'part2' },
      undefined,
    ],
    [
      '§ 2 VO. BGBl. II Nr. 459/2006',
      { application: 'BgblAuth', number: '459/2006', part: 'part2' },
      undefined,
    ],
    [
      '§ 1 Kdm. BGBl. I Nr. 50/2020',
      { application: 'BgblAuth', number: '50/2020', part: 'part1' },
      undefined,
    ],
  ])(
    'falls back to the gazette for "%s" when no provision matches (%o)',
    async (citation, expected, state) => {
      const fixture =
        expected.application === 'LgblAuth'
          ? 'search-lgblauth-40-2026-wien.json'
          : expected.application === 'BgblAuth'
            ? 'search-bgblauth-33-2013-part1.json'
            : 'search-bgblpdf-194-1961.json';
      searchLegislation.mockResolvedValue(zeroHits());
      searchGazette.mockResolvedValue(page(fixture));
      const res = await runToolContract(risLookupCitation, {
        citation,
        in_force_as_of,
        ...(state !== undefined && { state }),
      });
      expect(searchLegislation).toHaveBeenCalledTimes(1);
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
        gazetteNumber: expected.number,
        inForceAsOf: in_force_as_of,
      });
      expect(searchLegislation.mock.calls[0]?.[0]).not.toHaveProperty('title');
      expect(searchGazette).toHaveBeenCalledTimes(1);
      expect(searchGazette.mock.calls[0]?.[0]).toEqual(expected);
      expect(res.structuredContent).toMatchObject({ found: true, kind: 'gazette' });
      expectSameOnBothSurfaces(res);
    },
  );

  it('keeps gazette routing for generic act-kind + gazette + trailing version clause', async () => {
    for (const [citation, expectedOther] of [
      [
        '§ 5 des Bundesgesetzes BGBl. Nr. 51/1991 idF BGBl. I Nr. 10/2020',
        'BGBl. I Nr. 10/2020 (idF)',
      ],
      [
        '§ 5 des Bundesgesetzes BGBl. Nr. 51/1991, zuletzt geändert durch BGBl. I Nr. 10/2020',
        'BGBl. I Nr. 10/2020 (zuletzt geändert durch)',
      ],
    ] as const) {
      searchGazette.mockClear();
      searchLegislation.mockClear();
      searchLegislation.mockResolvedValue(zeroHits());
      searchGazette.mockResolvedValue(page('search-bgblpdf-194-1961.json'));
      const res = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect(searchLegislation.mock.calls[0]?.[0], citation).toMatchObject({
        gazetteNumber: '51/1991',
        sectionFrom: '5',
      });
      expect(searchLegislation.mock.calls[0]?.[0], citation).not.toHaveProperty('title');
      expect(searchGazette, citation).toHaveBeenCalledTimes(1);
      expect(searchGazette.mock.calls[0]?.[0], citation).toEqual({
        application: 'BgblPdf',
        number: '51/1991',
      });
      expect(res.structuredContent, citation).toMatchObject({
        found: true,
        kind: 'gazette',
        resolution_note: expect.stringContaining(expectedOther),
      });
      expectSameOnBothSurfaces(res);
    }
  });

  it('under forced kind: "norm", offers the original gazette when no provision matches', async () => {
    for (const [citation, state, expectedActKind, expectedOffer, forbidden] of [
      [
        '§ 5 des Bundesgesetzes BGBl. Nr. 51/1991',
        undefined,
        'Bundesgesetz',
        'citation: "BGBl. Nr. 51/1991"',
        undefined,
      ],
      [
        '§ 5 des Bundesgesetzes vom 12.12.1990, BGBl. Nr. 51/1991',
        undefined,
        'Bundesgesetz vom 12.12.1990',
        'citation: "BGBl. Nr. 51/1991"',
        undefined,
      ],
      [
        '§ 5 des Gesetzes LGBl. Nr. 59/1995',
        'steiermark',
        'Gesetz',
        'citation: "LGBl. Nr. 59/1995", state: \'steiermark\'',
        undefined,
      ],
      ['BG § 1 BGBl 1985/104', undefined, 'BG', 'citation: "BGBl 1985/104"', undefined],
      [
        '§ 5 des Bundesgesetzes BGBl. Nr. 51/1991 idF BGBl. I Nr. 10/2020',
        undefined,
        'Bundesgesetz',
        'citation: "BGBl. Nr. 51/1991"',
        '10/2020',
      ],
    ] as const) {
      searchLegislation.mockClear().mockResolvedValue(zeroHits());
      searchGazette.mockClear();
      const res = await runToolContract(risLookupCitation, {
        citation,
        kind: 'norm',
        in_force_as_of,
        ...(state !== undefined && { state }),
      });
      expect(searchLegislation, citation).toHaveBeenCalledTimes(1);
      expect(searchLegislation.mock.calls[0]?.[0], citation).not.toHaveProperty('title');
      expect(searchGazette, citation).not.toHaveBeenCalled();
      expect(res.structuredContent, citation).toMatchObject({ found: false, kind: 'norm' });
      const guidance = (res.structuredContent as { guidance: string }).guidance;
      expect(guidance, citation).toContain(expectedActKind);
      expect(guidance, citation).toContain(expectedOffer);
      if (forbidden !== undefined) {
        const offer = guidance.slice(guidance.indexOf('To look up'));
        expect(offer, citation).not.toContain(forbidden);
      }
      expectSameOnBothSurfaces(res);
    }
  });

  it('seam with Lane 1: blocks Art. 2, § 5 merge without switching activeLaw to a generic act-kind', async () => {
    for (const [citation, expectedFirstOther] of [
      [
        'DSG Art. 2, § 5 des Bundesgesetzes BGBl. Nr. 51/1991, § 6',
        '§ 5 des Bundesgesetzes BGBl. Nr. 51/1991',
      ],
      [
        'DSG Art. 2, § 5 des Bundesgesetzes vom 12. Dezember 1990, BGBl. Nr. 51/1991, § 6',
        '§ 5 des Bundesgesetzes vom 12. Dezember 1990, BGBl. Nr. 51/1991',
      ],
      ['DSG Art. 2, § 1 BG BGBl 1985/104, § 6', '§ 1 BG BGBl 1985/104'],
    ] as const) {
      searchLegislation.mockClear();
      searchLegislation.mockResolvedValue(page('search-brkons-nor40212006.json'));
      const res = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect(searchLegislation, citation).toHaveBeenCalledTimes(1);
      expect(searchLegislation.mock.calls[0]?.[0], citation).toMatchObject({
        title: 'DSG',
        sectionFrom: '2',
        sectionType: 'Artikel',
      });
      const note = (res.structuredContent as { resolution_note: string }).resolution_note;
      expect(note, citation).toContain(
        `The entry also cites ${expectedFirstOther} and DSG § 6 — look each up as its own citation.`,
      );
      expect(note, citation).not.toContain('Bundesgesetzes § 6');
      expect(note, citation).not.toContain('BG § 6');
      expectSameOnBothSurfaces(res);
    }
  });

  it('preserves real-law negative controls before a gazette', async () => {
    searchLegislation.mockResolvedValue(page('search-brkons-bvg-article-130.json'));
    const bvg = await runToolContract(risLookupCitation, {
      citation: 'Art. 130 des Bundes-Verfassungsgesetzes, BGBl. Nr. 1/1930',
      in_force_as_of,
    });
    expect(searchGazette).not.toHaveBeenCalled();
    expect(searchLegislation).toHaveBeenCalledTimes(1);
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      title: 'Bundes-Verfassungsgesetz',
      sectionFrom: '130',
      sectionType: 'Artikel',
    });
    expect(bvg.structuredContent).toMatchObject({
      found: true,
      kind: 'norm',
      record: { document_number: 'NOR40211956' },
    });
    expectSameOnBothSurfaces(bvg);

    for (const [citation, expectedTitle, section, sectionType, state] of [
      ['§ 1 LVG, BGBl. Nr. 172/1966', 'LVG', '1', 'Paragraph', undefined],
      ['§ 1 B-VG, BGBl. Nr. 1/1930', 'B-VG', '1', 'Paragraph', undefined],
      ['§ 1 VG, BGBl. Nr. 1/1990', 'VG', '1', 'Paragraph', undefined],
      ['§ 1 S. BG, LGBl. Nr. 1/1990', 'S. BG', '1', 'Paragraph', 'salzburg'],
      [
        '§ 5 Anti-Doping-Bundesgesetz 2021, BGBl. I Nr. 152/2020',
        'Anti-Doping-Bundesgesetz 2021',
        '5',
        'Paragraph',
        undefined,
      ],
      [
        '§ 6 Datenschutzgesetz, BGBl. I Nr. 165/1999',
        'Datenschutzgesetz',
        '6',
        'Paragraph',
        undefined,
      ],
      ['§ 28 Abs. 1 VwGVG, BGBl. I Nr. 33/2013', 'VwGVG', '28', 'Paragraph', undefined],
      [
        'Art. 7 Staatsvertrag von Wien, BGBl. Nr. 152/1955',
        'Staatsvertrag von Wien',
        '7',
        'Artikel',
        undefined,
      ],
      [
        '§ 11 Abs. 3 2. COVID-19-MaßnahmenV, BGBl. II Nr. 278/2021',
        '2. COVID-19-MaßnahmenV',
        '11',
        'Paragraph',
        undefined,
      ],
    ] as const) {
      searchLegislation.mockClear();
      searchGazette.mockClear();
      searchLegislation.mockResolvedValue(zeroHits());
      const res = await lookup({
        citation,
        in_force_as_of,
        ...(state !== undefined && { state }),
      });
      expect(searchGazette, citation).not.toHaveBeenCalled();
      expect(searchLegislation, citation).toHaveBeenCalled();
      expect(searchLegislation.mock.calls[0]?.[0], citation).toMatchObject({
        title: expectedTitle,
        sectionFrom: section,
        sectionType,
      });
      expect(res.kind, citation).toBe('norm');
    }
  });

  it.each<[string, (n: number) => string]>([
    [
      'repeated generic act-kind + date runs before gazette',
      (n) => `§ 5 ${'Bundesgesetz vom 12.12.1990 '.repeat(Math.floor(n / 28))}BGBl. Nr. 51/1991`,
    ],
    [
      'one long line of act-kind words ending in a break before gazette',
      (n) => `§ 5 ${'Bundesgesetz '.repeat(Math.floor(n / 13))}\nBGBl. Nr. 51/1991`,
    ],
    [
      'CRLF breaks between act-kind, date, and gazette',
      (n) =>
        `§ 5 des Bundesgesetzes${'  \r\n'.repeat(Math.floor(n / 4))}vom 12.12.1990, BGBl. Nr. 51/1991`,
    ],
    [
      'repeated German month dates in comma/chain entry',
      (n) => `DSG Art. 2, ${'12. Dezember 1990 '.repeat(Math.floor(n / 18))}§ 6`,
    ],
  ])('stays linear (#195): %s', { timeout: 0 }, async (_shape, build) => {
    searchLegislation.mockResolvedValue(zeroHits());
    searchGazette.mockResolvedValue(zeroHits());
    await expectLinearResolution(build, {}, 1_250);
  });

  it('stays linear (5k–320k, #195): long space run inside dated generic act-kind before gazette', {
    timeout: 0,
  }, async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    searchGazette.mockResolvedValue(zeroHits());
    await expectLinearResolution(
      (n) => `§ 5 des Bundesgesetzes vom 12.${' '.repeat(n)}12.1990, BGBl. Nr. 51/1991`,
      {},
    );
  });
});

describe('risLookupCitation — title and abbreviation (#198, #199)', () => {
  const in_force_as_of = '2026-12-22';
  const procedure = 'Verwaltungsgerichtsverfahrensgesetz (VwGVG)';
  const convention = 'Konvention zum Schutze der Menschenrechte und Grundfreiheiten (EMRK)';
  const lookupPair = (citation: string, hints: Record<string, string> = {}) =>
    runToolContract(risLookupCitation, { citation, in_force_as_of, ...hints });

  it('retries a spaced f after a confirmed title pair has no suffixed provision', async () => {
    const law = page('search-brkons-vwgvg-section-28.json');
    const heading = pageRefiled('search-brkons-vwgvg-section-28.json', { sectionLabel: '§ 0' });
    searchLegislation
      .mockResolvedValueOnce(zeroHits())
      .mockResolvedValueOnce(heading)
      .mockResolvedValueOnce(zeroHits())
      .mockResolvedValueOnce(law);
    const res = await lookupPair(`§ 28 f ${procedure}`);
    expect(res.structuredContent).toMatchObject({
      found: true,
      record: { law_id: '20008255', document_number: 'NOR40196850' },
      resolution_note: expect.stringContaining('and following'),
    });
    expect(searchLegislation.mock.calls.map(([q]) => q.sectionFrom)).toEqual([
      '28f',
      '0',
      '28f',
      '28',
    ]);
    expect(searchLegislation.mock.calls[3]?.[0]).toEqual({
      application: 'BrKons',
      lawId: '20008255',
      sectionFrom: '28',
      sectionTo: '28',
      sectionType: 'Paragraph',
      inForceAsOf: in_force_as_of,
      pageSize: 100,
    });
    expectSameOnBothSurfaces(res);
  });

  it.each(['partial', 'neighbor', 'exact'])(
    'keeps a spaced f on a %s title pair page',
    async (kind) => {
      const heading = pageRefiled('search-brkons-vwgvg-section-28.json', { sectionLabel: '§ 0' });
      const hit = pageRefiled('search-brkons-vwgvg-section-28.json', {
        sectionLabel: kind === 'neighbor' ? '§ 28g' : '§ 28f',
      });
      searchLegislation
        .mockResolvedValueOnce(zeroHits())
        .mockResolvedValueOnce(heading)
        .mockResolvedValueOnce(kind === 'partial' ? { ...zeroHits(), total: 101 } : hit);
      const res = await lookupPair(`§ 28 f ${procedure}`);
      expect(res.structuredContent).toMatchObject({ found: kind === 'exact' });
      expect(searchLegislation).toHaveBeenCalledTimes(3);
      expect(contentText(res)).not.toContain('and following');
      expectSameOnBothSurfaces(res);
    },
  );

  it('keeps a literal provision hit and leaves prose unclassified', async () => {
    searchLegislation.mockResolvedValue(page('search-brkons-vwgvg-section-28.json'));
    const res = await lookupPair(`§ 28 Abs. 1 ${procedure}`);
    expect(res.structuredContent).toMatchObject({
      found: true,
      record: { law_id: '20008255', document_number: 'NOR40196850' },
    });
    expectSameOnBothSurfaces(res);
    const prose = await lookupPair('Das ist keine Norm (ABC)');
    expect(prose.structuredContent).toMatchObject({ kind: 'unknown', found: false });
    expectSameOnBothSurfaces(prose);
    expect(searchLegislation).toHaveBeenCalledTimes(1);
    expect(searchLegislation.mock.calls[0]?.[0].title).toBe(procedure);
  });

  const articles = page('search-brkons-emrk-article-6.json');
  const [main, transition] = articles.hits;
  if (
    main?.metadata.controller !== 'Bundesrecht' ||
    transition?.metadata.controller !== 'Bundesrecht'
  )
    throw new Error('Missing EMRK articles');
  const transitionalMetadata = transition.metadata;
  const heading = {
    ...main,
    documentNumber: 'NOR40233921',
    metadata: {
      ...main.metadata,
      sectionLabel: '§ 0',
      title:
        '(Übersetzung)\nKONVENTION ZUM SCHUTZE DER MENSCHENRECHTE UND GRUNDFREIHEITEN\nStF: BGBl. Nr. 210/1958',
    },
  };
  const protocol = {
    ...heading,
    documentNumber: 'NOR11000310',
    metadata: {
      ...heading.metadata,
      lawId: '10000309',
      shortTitle: 'Europäische Menschenrechtskonvention (Zusatzprotokoll)',
      title: 'ZUSATZPROTOKOLL ZUR KONVENTION ZUM SCHUTZE DER MENSCHENRECHTE UND GRUNDFREIHEITEN',
    },
  };
  const results = (...hits: RisHit[]) => ({ ...articles, total: hits.length, hits });
  const sectionZero = { sectionFrom: '0', sectionTo: '0', sectionType: 'Paragraph' };
  const shortConvention = 'Europäische Menschenrechtskonvention (EMRK)';
  it.each([
    'Art. 6 Datenschutz-Grundverordnung (DSGVO)',
    'Datenschutzgrundverordnung (DSGVO)',
    'Art. 8 Charta der Grundrechte der Europäischen Union (GRC)',
  ])('offers the EU source on an unmatched pair in %s', async (citation) => {
    searchLegislation.mockResolvedValue(zeroHits());
    const res = await lookupPair(citation);
    expect(res.structuredContent).toMatchObject({
      found: false,
      guidance: expect.stringContaining('EUR-Lex'),
    });
    expectSameOnBothSurfaces(res);
  });

  it.each([
    'Art 2 DSG, § 6, StGB § 11',
    'Art. II DSG, § 6, StGB § 11',
    'Artikel 2 DSG, § 6, StGB § 11',
    'Art. 2 DSG, § 6',
  ])('keeps a nested paragraph with a preceding bare article in %s', async (citation) => {
    searchLegislation.mockResolvedValue(page('search-brkons-dsg-section-6.json'));
    const res = await lookupPair(citation);
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      title: 'DSG',
      sectionFrom: '6',
      sectionType: 'Paragraph',
    });
    expect(res.structuredContent).toMatchObject({
      found: true,
      record: { document_number: 'NOR40195902' },
    });
    if (citation.includes('StGB')) expect(contentText(res)).toContain('also cites StGB § 11');
    expectSameOnBothSurfaces(res);
  });

  it.each(['Art 2 DSG, § 6 StGB', 'Art 2 Abs. 1 DSG, § 6', 'Art 2 DSG und § 6'])(
    'keeps the independent Artikel in %s',
    async (citation) => {
      searchLegislation.mockResolvedValue(zeroHits());
      await lookupPair(citation);
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
        title: 'DSG',
        sectionFrom: '2',
        sectionType: 'Artikel',
      });
    },
  );

  it.each([shortConvention, convention])(
    'keeps the nested Artikel fallback for %s',
    async (title) => {
      searchLegislation
        .mockResolvedValueOnce(zeroHits())
        .mockResolvedValueOnce(results(heading))
        .mockResolvedValueOnce(zeroHits())
        .mockResolvedValueOnce(results(transition, main));
      const res = await lookupPair(`Art. 6 § 1 ${title} a.F.`);
      expect(res.structuredContent).toMatchObject({
        found: true,
        record: { document_number: 'NOR12016937' },
        alternatives_count: 1,
      });
      const text = readCommonMark(contentText(res));
      for (const phrase of [
        'paragraph 1 of Art 6',
        'section_type: Artikel',
        'was not applied',
        'law_id: "10000308"',
      ])
        expect(text).toContain(phrase);
      expect(text).not.toContain('RIS files the provision returned as');
      expect(searchLegislation.mock.calls[3]?.[0]).toMatchObject({
        lawId: '10000308',
        sectionFrom: '6',
        sectionTo: '6',
        sectionType: 'Artikel',
        inForceAsOf: in_force_as_of,
      });
      expectSameOnBothSurfaces(res);
    },
  );

  it.each(['§ 1', '§ 1a', 'Art. 7 § 1'])(
    'keeps %s from authorizing an Artikel fallback',
    async (sectionLabel) => {
      const paragraph = { ...main, metadata: { ...heading.metadata, sectionLabel } };
      searchLegislation
        .mockResolvedValueOnce(zeroHits())
        .mockResolvedValueOnce(results(heading))
        .mockResolvedValueOnce(results(paragraph))
        .mockResolvedValueOnce(results(main));
      const res = await lookupPair(`Art. 6 § 1 ${convention}`);
      expect(res.structuredContent).toMatchObject({ found: false });
      expect(searchLegislation).toHaveBeenCalledTimes(3);
      expectSameOnBothSurfaces(res);
    },
  );

  it('rejects a same-law § on the Artikel fallback page', async () => {
    const paragraph = { ...main, metadata: { ...heading.metadata, sectionLabel: 'Art. 6 § 2' } };
    searchLegislation
      .mockResolvedValueOnce(zeroHits())
      .mockResolvedValueOnce(results(heading))
      .mockResolvedValueOnce(zeroHits())
      .mockResolvedValueOnce(results(main, paragraph));
    const res = await lookupPair(`Art. 6 § 1 ${convention}`);
    expect(res.structuredContent).toMatchObject({ found: false });
    expect(searchLegislation).toHaveBeenCalledTimes(4);
    expectSameOnBothSurfaces(res);
  });

  it('reuses the complete literal page once the heading distinguishes duplicate articles', async () => {
    searchLegislation
      .mockResolvedValueOnce(results(transition, main))
      .mockResolvedValueOnce(results(heading))
      .mockRejectedValueOnce(timeout('unnecessary request'));
    const res = await lookupPair(`Art. 6 ${shortConvention}`);
    expect(res.structuredContent).toMatchObject({
      found: true,
      record: { document_number: 'NOR12016937' },
    });
    expect(searchLegislation).toHaveBeenCalledTimes(2);
    expectSameOnBothSurfaces(res);
  });

  it.each(['auto', 'norm'])('resolves the bare title via § 0 in %s mode', async (kind) => {
    const [provision] = page('search-brkons-vwgvg-section-28.json').hits;
    if (provision?.metadata.controller !== 'Bundesrecht') throw new Error('Missing VwGVG');
    searchLegislation.mockResolvedValue(
      results({
        ...provision,
        documentNumber: 'NOR40254640',
        metadata: { ...provision.metadata, sectionLabel: '§ 0' },
      }),
    );
    const res = await lookupPair(`${procedure} a.F.`, { kind });
    expect(res.structuredContent).toMatchObject({
      found: true,
      kind: 'norm',
      record: { law_id: '20008255', document_number: 'NOR40254640' },
      resolution_note: expect.stringContaining('was not applied'),
    });
    expect(searchLegislation.mock.calls.map(([params]) => params)).toEqual([
      {
        application: 'BrKons',
        title: procedure,
        inForceAsOf: in_force_as_of,
        pageSize: 100,
        ...sectionZero,
      },
    ]);
    expectSameOnBothSurfaces(res);
  });

  it.each([
    [`Art. 6 ${convention}`, false],
    [`${convention} Art. 6`, true],
    [`${convention}, Art. 6`, false],
    [`Art. 6 ${convention} a.F. iVm Art. 8`, true],
  ] as const)('resolves %s by law ID and original publication', async (citation, reverse) => {
    searchLegislation
      .mockResolvedValueOnce(zeroHits())
      .mockResolvedValueOnce(reverse ? results(protocol, heading) : results(heading, protocol))
      .mockResolvedValueOnce(reverse ? results(transition, main) : results(main, transition));
    const res = await lookupPair(citation);
    expect(res.structuredContent).toMatchObject({
      found: true,
      kind: 'norm',
      record: { law_id: '10000308', document_number: 'NOR12016937' },
      alternatives_count: 1,
      resolution_note: expect.stringContaining('law_id: "10000308"'),
    });
    const text = readCommonMark(contentText(res));
    expect(text).toContain('§ 0');
    expect(text).toContain('BGBl. Nr. 210/1958');
    if (citation.includes('iVm')) {
      expect(text).toContain('was not applied');
      expect(text).toContain(`also cites ${convention} Art. 8`);
    }
    const shared = { application: 'BrKons', inForceAsOf: in_force_as_of, pageSize: 100 };
    const article = { sectionFrom: '6', sectionTo: '6', sectionType: 'Artikel' };
    const calls = searchLegislation.mock.calls;
    expect(calls.map(([params]) => params)).toEqual([
      { ...shared, ...article, title: convention },
      { ...shared, ...sectionZero, title: convention },
      { ...shared, ...article, lawId: '10000308' },
    ]);
    expect(calls.every(([, , budget]) => budget !== undefined && budget === calls[0]?.[2])).toBe(
      true,
    );
    expectSameOnBothSurfaces(res);
  });

  it.each(['§ 6 Datenschutzgesetz (DSG)', 'Datenschutzgesetz (DSG) § 6'])(
    'keeps the unqualified paragraph in %s',
    async (citation) => {
      searchLegislation.mockResolvedValue(page('search-brkons-dsg-section-6.json'));
      const res = await lookupPair(citation);
      expect(res.structuredContent).toMatchObject({
        found: true,
        record: { document_number: 'NOR40195902' },
      });
      expectSameOnBothSurfaces(res);
    },
  );

  it('distinguishes the bare convention from the protocol with the same abbreviation and publication', async () => {
    searchLegislation.mockResolvedValue(results(protocol, heading));
    const res = await lookupPair(convention);
    expect(res.structuredContent).toMatchObject({
      found: true,
      record: { law_id: '10000308', document_number: 'NOR40233921' },
    });
    expectSameOnBothSurfaces(res);
  });

  it.each([
    ['missing heading', zeroHits()],
    [
      'two matching laws',
      results(heading, { ...heading, metadata: { ...heading.metadata, lawId: '10000309' } }),
    ],
    ['protocol alone', results(protocol)],
    ['other section', results(main)],
    ['unread headings', { ...results(heading), total: 101 }],
    ['missing ID', results({ ...heading, metadata: { ...heading.metadata, lawId: '' } })],
    ['missing title', results({ ...heading, metadata: { ...heading.metadata, title: '' } })],
    [
      'missing abbreviation',
      results({ ...heading, metadata: { ...heading.metadata, abbreviation: '' } }),
    ],
  ] as const)('stops at § 0 with %s', async (_, response) => {
    searchLegislation.mockResolvedValueOnce(zeroHits()).mockResolvedValueOnce(response);
    const res = await lookupPair(`Art. 6 ${convention} a.F.`);
    expect(searchLegislation).toHaveBeenCalledTimes(2);
    expect(res.structuredContent).toMatchObject({
      found: false,
      kind: 'norm',
      guidance: expect.stringContaining('was not applied'),
    });
    expect(contentText(res)).not.toContain('this is the text in force');
    expectSameOnBothSurfaces(res);
  });

  it.each([
    ['two original publications', results(main, { ...main, documentNumber: 'NOR40193175' })],
    ['no match', zeroHits()],
    ['unread matches', { ...results(main), total: 101 }],
    ['wrong law', results(articles.hits[6]!)],
    ['wrong section', results(heading)],
    [
      'missing publication beside an exact match',
      results(main, { ...transition, metadata: { ...transitionalMetadata, originalGazette: '' } }),
    ],
  ] as const)('leaves the provision unresolved with %s', async (_, response) => {
    searchLegislation
      .mockResolvedValueOnce(zeroHits())
      .mockResolvedValueOnce(results(heading))
      .mockResolvedValueOnce(response);
    const res = await lookupPair(`Art. 6 ${convention}`);
    expect(searchLegislation).toHaveBeenCalledTimes(3);
    expect(res.structuredContent).toMatchObject({ found: false, kind: 'norm' });
    expectSameOnBothSurfaces(res);
  });

  it.each([
    ['§ 0', timeout('slow'), 'retry the same citation'],
    ['law_id', serviceUnavailable('down'), 'retry the same citation'],
    ['law_id', validationError('bad filter'), 'unknown'],
  ] as const)('discloses a failed %s search', async (step, error, note) => {
    searchLegislation.mockResolvedValueOnce(zeroHits());
    if (step === 'law_id') searchLegislation.mockResolvedValueOnce(results(heading));
    searchLegislation.mockRejectedValueOnce(error);
    const res = await lookupPair(`Art. 6 ${convention}`);
    expect(res.structuredContent).toMatchObject({
      found: false,
      kind: 'norm',
      guidance: expect.stringContaining(note),
    });
    expect(contentText(res)).toContain(step);
    expectSameOnBothSurfaces(res);
  });

  it('never substitutes a conflicting acronym or a different jurisdiction', async () => {
    searchLegislation.mockResolvedValue(results(heading));
    for (const [citation, hints] of [
      [`Datenschutzgesetz (EMRK)`, {}],
      [convention, { state: 'wien' }],
      ['Konvention zum Schutze der Menschenrechte und Grundfreiheiten (DSG)', {}],
    ] as const) {
      const res = await lookupPair(citation, hints);
      expect(res.structuredContent).toMatchObject({ found: false, kind: 'norm' });
      expect(searchLegislation.mock.calls.at(-1)?.[0]).toMatchObject({ title: citation, ...hints });
      expectSameOnBothSurfaces(res);
    }
    expect(searchLegislation).toHaveBeenCalledTimes(3);
  });

  it('keeps the same state and date through the ID search', async () => {
    const [law] = page('search-lrkons-bo-wien-section-1.json').hits;
    if (law?.metadata.controller !== 'Landesrecht') throw new Error('Missing Bauordnung für Wien');
    const title = 'Bauordnung für Wien (BO für Wien)';
    searchLegislation
      .mockResolvedValueOnce(zeroHits())
      .mockResolvedValueOnce(
        results({ ...law, metadata: { ...law.metadata, sectionLabel: '§ 0' } }),
      )
      .mockResolvedValueOnce(results(law));
    const res = await lookupPair(`§ 1 ${title}`, { state: 'wien' });
    expect(res.structuredContent).toMatchObject({ found: true, record: { law_id: '20000006' } });
    for (const [query] of searchLegislation.mock.calls)
      expect(query).toMatchObject({
        application: 'LrKons',
        state: 'wien',
        inForceAsOf: in_force_as_of,
      });
    expect(searchLegislation.mock.calls[2]?.[0]).toMatchObject({
      lawId: '20000006',
      sectionFrom: '1',
    });
    expectSameOnBothSurfaces(res);
  });

  it('stops before the ID search when cancelled during § 0', async () => {
    const controller = new AbortController();
    searchLegislation.mockResolvedValueOnce(zeroHits()).mockImplementationOnce(async () => {
      controller.abort();
      return results(heading);
    });
    const res = await runToolContract(
      risLookupCitation,
      { citation: `Art. 6 ${convention}` },
      { context: { signal: controller.signal } },
    );
    expect(res.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.RequestCancelled },
    });
    expect(contentText(res)).toMatch(/cancel|aborted/i);
    expect(searchLegislation).toHaveBeenCalledTimes(2);
  });

  it.each<[string, (n: number) => string]>([
    ['nested pairs', (n) => `Datenschutzgesetz ${'('.repeat(n)}${')'.repeat(n)} (DSG)`],
    ['unclosed pairs', (n) => `Datenschutzgesetz ${'('.repeat(n)}(DSG)`],
    ['long line before a break', (n) => `Datenschutzgesetz (${'A'.repeat(n)}\nZ)`],
    ['line breaks throughout', (n) => `Datenschutzgesetz${'  \r\n'.repeat(n / 4)}(DSG)`],
    ['long ordinal', (n) => `Datenschutzgesetz (${'1'.repeat(n)}. AB)`],
  ])('stays linear on %s', { timeout: 0 }, async (shape, build) => {
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution(build, {}, shape === 'long ordinal' ? 5000 : 1250);
  });
});

describe('risLookupCitation — parenthesized Refugee Convention aliases (#196)', () => {
  const in_force_as_of = '2026-12-22';
  const REFUGEE_TITLE = 'Konvention über die Rechtsstellung der Flüchtlinge';

  it.each([
    'Art. 1 Abschnitt A Z 2 der Genfer Flüchtlingskonvention (GFK)',
    'Art. 1 Abschnitt A Z 2 der Konvention über die Rechtsstellung der Flüchtlinge (GFK), BGBl. Nr. 55/1955',
    'Art. 1 Abschnitt A Z 2 der Konvention über die Rechtsstellung der Flüchtlinge (GFK)',
    'Genfer Flüchtlingskonvention (GFK) Art. 1 Abschnitt A Z 2',
    'Konvention über die Rechtsstellung der Flüchtlinge (GFK) Art. 1',
    'Genfer Flüchtlingskonvention (FlKonv) Art. 1',
    'Konvention über die Rechtsstellung der Flüchtlinge (FlKonv) Art. 1',
    'Art. 1 GFK (Konvention über die Rechtsstellung der Flüchtlinge)',
    'Art. 1 GFK (Genfer Flüchtlingskonvention)',
    '(Art. 1 Abschnitt A Z 2 der Genfer Flüchtlingskonvention (GFK))',
  ])(
    'resolves parenthesized "%s" → NOR40054674 in 1 request with no mismatch warning',
    async (citation) => {
      searchLegislation.mockResolvedValue(page('search-brkons-refugee-conv-article-1.json'));
      const res = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect(searchGazette).not.toHaveBeenCalled();
      expect(searchLegislation).toHaveBeenCalledTimes(1);
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
        application: 'BrKons',
        title: REFUGEE_TITLE,
        sectionFrom: '1',
        sectionTo: '1',
        sectionType: 'Artikel',
      });
      expect(res.structuredContent).toMatchObject({
        found: true,
        kind: 'norm',
        record: { document_number: 'NOR40054674' },
        resolution_note: expect.stringContaining(`title "${REFUGEE_TITLE}"`),
      });
      const note = (res.structuredContent as { resolution_note: string }).resolution_note;
      expect(note).not.toContain('RIS files the law returned under');
      expect(note).not.toContain('was not applied');
      expectSameOnBothSurfaces(res);
    },
  );

  it.each([
    'Genfer Flüchtlingskonvention (GFK)',
    'Konvention über die Rechtsstellung der Flüchtlinge (GFK)',
    'Genfer Flüchtlingskonvention (FlKonv)',
    'GFK (Konvention über die Rechtsstellung der Flüchtlinge)',
  ])(
    'classifies bare "%s" as norm and resolves in 1 request with no mismatch warning',
    async (citation) => {
      searchLegislation.mockResolvedValue(page('search-brkons-refugee-conv-article-1.json'));
      const res = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect(searchLegislation).toHaveBeenCalledTimes(1);
      expect(searchLegislation.mock.calls[0]?.[0]).toEqual({
        application: 'BrKons',
        inForceAsOf: in_force_as_of,
        pageSize: 100,
        title: REFUGEE_TITLE,
      });
      expect(res.structuredContent).toMatchObject({
        found: true,
        kind: 'norm',
        record: { document_number: 'NOR40054674' },
      });
      const note = (res.structuredContent as { resolution_note: string }).resolution_note;
      expect(note).not.toContain('RIS files the law returned under');
      expectSameOnBothSurfaces(res);
    },
  );

  it('composes parenthesized Refugee Convention aliases with #194 change clauses and Fold-in 2 a.F.', async () => {
    for (const citation of [
      'Art. 1 Abschnitt A Z 2 der Genfer Flüchtlingskonvention (GFK) a.F.',
      'Art. 1 Abschnitt A Z 2 der Konvention über die Rechtsstellung der Flüchtlinge (GFK), BGBl. Nr. 55/1955, zuletzt geändert durch BGBl. Nr. 78/1974',
    ]) {
      searchLegislation.mockClear();
      searchGazette.mockClear();
      searchLegislation.mockResolvedValue(page('search-brkons-refugee-conv-article-1.json'));
      const res = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect(searchGazette, citation).not.toHaveBeenCalled();
      expect(searchLegislation, citation).toHaveBeenCalledTimes(1);
      expect(searchLegislation.mock.calls[0]?.[0], citation).toMatchObject({
        title: REFUGEE_TITLE,
        sectionFrom: '1',
        sectionType: 'Artikel',
      });
      const note = (res.structuredContent as { resolution_note: string }).resolution_note;
      expect(note, citation).toContain('The version the cite names was not applied');
      expect(note, citation).not.toContain('RIS files the law returned under');
      expectSameOnBothSurfaces(res);
    }
  });

  it('preserves negative controls: state hint, (Protokoll) qualifiers, non-matching outer/inner, and other parenthesized titles', async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    await runToolContract(risLookupCitation, {
      citation: 'Art. 1 Genfer Flüchtlingskonvention (GFK)',
      state: 'wien',
      in_force_as_of,
    });
    expect(searchLegislation).toHaveBeenCalledTimes(1);
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      application: 'LrKons',
      state: 'wien',
      title: 'Genfer Flüchtlingskonvention (GFK)',
      sectionFrom: '1',
      sectionType: 'Artikel',
    });

    searchLegislation.mockClear();
    await runToolContract(risLookupCitation, {
      citation: 'Genfer Flüchtlingskonvention (GFK)',
      state: 'wien',
      in_force_as_of,
    });
    expect(searchLegislation).toHaveBeenCalledTimes(1);
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      application: 'LrKons',
      state: 'wien',
      title: 'Genfer Flüchtlingskonvention (GFK)',
    });

    for (const [citation, expectedTitle] of [
      [
        'Art. 1 Genfer Flüchtlingskonvention (Protokoll)',
        'Genfer Flüchtlingskonvention (Protokoll)',
      ],
      [
        'Art. 1 Protokoll über die Rechtsstellung der Flüchtlinge (GFK)',
        'Protokoll über die Rechtsstellung der Flüchtlinge (GFK)',
      ],
      ['Art. 1 (GFK)', '(GFK)'],
      ['Art. 1 Genfer Flüchtlingskonvention ((GFK))', 'Genfer Flüchtlingskonvention ((GFK))'],
      [
        '§ 28 Abs. 1 Verwaltungsgerichtsverfahrensgesetz (VwGVG)',
        'Verwaltungsgerichtsverfahrensgesetz (VwGVG)',
      ],
      [
        '§ 1 Staatsgrenze Österreich - Slowenien (Grenzabschn. II, IV bis VII u.a)',
        'Staatsgrenze Österreich - Slowenien (Grenzabschn. II, IV bis VII u.a)',
      ],
    ] as const) {
      searchLegislation.mockClear();
      searchLegislation.mockResolvedValue(zeroHits());
      await lookup({ citation, in_force_as_of });
      expect(searchLegislation.mock.calls[0]?.[0], citation).toMatchObject({
        title: expectedTitle,
      });
    }
  });

  it.each<[string, (n: number) => string]>([
    [
      'repeated parens in bare alias candidate',
      (n) => `Genfer Flüchtlingskonvention ${'()'.repeat(Math.floor(n / 2))}`,
    ],
    [
      'repeated parens in section-first alias candidate',
      (n) => `Art. 1 Genfer Flüchtlingskonvention ${'()'.repeat(Math.floor(n / 2))}(GFK)`,
    ],
    [
      'one long line of parens ending in a break',
      (n) => `Art. 1 Genfer Flüchtlingskonvention ${'('.repeat(n)}\n(GFK)`,
    ],
    [
      'CRLF breaks before parenthesized alias',
      (n) => `Art. 1 Genfer Flüchtlingskonvention${'  \r\n'.repeat(Math.floor(n / 4))}(GFK)`,
    ],
  ])('stays linear (#196): %s', { timeout: 0 }, async (_shape, build) => {
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution(build, {}, 1_250);
  });

  it('stays linear (5k–320k, #196): long run of opening parens before (GFK)', {
    timeout: 0,
  }, async () => {
    searchLegislation.mockResolvedValue(zeroHits());
    await expectLinearResolution(
      (n) => `Art. 1 Genfer Flüchtlingskonvention ${'('.repeat(n)}(GFK)`,
      {},
    );
  });
});

describe('risLookupCitation — pre-change characterization for verify fix round negative controls', () => {
  const in_force_as_of = '2026-12-22';

  it('pins existing negative controls across Art+§ splits, . -chains, version clauses, generic act-kinds, and i.d.g.F.', async () => {
    // Finding 1 negative controls: own-law / plural-list / gazette-act splits stay split; same-law iVm stays omitted
    for (const [citation, title, section, sectionType, expectedClause] of [
      [
        'DSG Art. 2, § 28 VwGVG',
        'DSG',
        '2',
        'Artikel',
        'The entry also cites § 28 VwGVG — look it up as its own citation.',
      ],
      [
        'DSG Art. 2, § 28 Abs. 1 VwGVG iVm B-VG Art 9',
        'DSG',
        '2',
        'Artikel',
        'The entry also cites § 28 Abs. 1 VwGVG and B-VG Art 9 — look each up as its own citation.',
      ],
      [
        'DSG Art. 2, §§ 1 und 2 VwGVG',
        'DSG',
        '2',
        'Artikel',
        'The entry also cites §§ 1 und 2 VwGVG — look it up as its own citation.',
      ],
      [
        'DSG Art. 2, § 5 des Bundesgesetzes BGBl. Nr. 51/1991',
        'DSG',
        '2',
        'Artikel',
        'The entry also cites § 5 des Bundesgesetzes BGBl. Nr. 51/1991 — look it up as its own citation.',
      ],
      [
        'GGG Art. 5, § 1 iVm § 2',
        'GGG',
        '1',
        'Paragraph',
        'The remainder was not resolved: iVm § 2.',
      ],
      ['DSG § 5 iVm § 6', 'DSG', '5', 'Paragraph', 'The remainder was not resolved: iVm § 6.'],
    ] as const) {
      searchLegislation.mockClear();
      searchLegislation.mockResolvedValue(zeroHits());
      const res = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect(searchLegislation.mock.calls[0]?.[0], citation).toMatchObject({
        title,
        sectionFrom: section,
        sectionType,
      });
      expect((res.structuredContent as { guidance: string }).guidance, citation).toContain(
        expectedClause,
      );
      expectSameOnBothSurfaces(res);
    }

    // Finding 2 negative controls: same-law / ff / non-joined . -chains stay unchanged
    for (const [citation, expectedClause] of [
      ['DSG § 5 ff. ZPO § 179', 'The entry also cites ZPO § 179 — look it up as its own citation.'],
      [
        'DSG § 5 iVm § 6. ZPO § 179',
        'The entry also cites ZPO § 179 — look it up as its own citation.',
      ],
      [
        'DSG § 5. 1. COVID-19-JuBG § 1',
        'The entry also cites 1. COVID-19-JuBG § 1 — look it up as its own citation.',
      ],
    ] as const) {
      searchLegislation.mockClear();
      searchLegislation.mockResolvedValue(page('search-brkons-dsg-section-6.json'));
      const res = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect(searchLegislation, citation).toHaveBeenCalledTimes(1);
      expect(searchLegislation.mock.calls[0]?.[0], citation).toMatchObject({
        title: 'DSG',
        sectionFrom: '5',
        sectionType: 'Paragraph',
      });
      const note = (res.structuredContent as { resolution_note: string }).resolution_note;
      expect(note, citation).toContain(expectedClause);
      expect(note, citation).not.toContain('and following');
      expect(note, citation).not.toContain('The remainder was not resolved');
      expectSameOnBothSurfaces(res);
    }

    // Finding 3 negative controls: internal joiners inside version clauses do not split
    for (const [citation, expectedOther] of [
      [
        'DSG § 5 idF BGBl. I Nr. 1/2020 und BGBl. I Nr. 2/2020, § 6',
        'The entry also cites DSG § 6 — look it up as its own citation.',
      ],
      [
        'DSG § 5 idF des Maß- und Eichgesetzes, § 6',
        'The entry also cites DSG § 6 — look it up as its own citation.',
      ],
      [
        'DSG § 5 idF BGBl. I Nr. 70/2024, § 6',
        'The entry also cites DSG § 6 — look it up as its own citation.',
      ],
    ] as const) {
      searchLegislation.mockClear();
      searchLegislation.mockResolvedValue(page('search-brkons-dsg-section-6.json'));
      const res = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect(searchLegislation.mock.calls[0]?.[0], citation).toMatchObject({
        title: 'DSG',
        sectionFrom: '5',
        sectionType: 'Paragraph',
      });
      const note = (res.structuredContent as { resolution_note: string }).resolution_note;
      expect(note, citation).toContain('The version the cite names was not applied');
      expect(note, citation).toContain(expectedOther);
      expectSameOnBothSurfaces(res);
    }

    // Finding 4 & 8 negative controls: bare a.F./n.F./i.d.g.F. before a new law still splits
    for (const [citation, expectedTitle, expectedSection, expectedOther, expectVersion] of [
      ['DSG § 5 a.F. ZPO § 179', 'DSG', '5', 'ZPO § 179', true],
      ['DSG § 5 n.F. ZPO § 179', 'DSG', '5', 'ZPO § 179', true],
      ['ZPO § 179 i.d.g.F. ZPO § 275', 'ZPO', '179', 'ZPO § 275', false],
      ['ZPO § 179 i.d.g.F. 1. COVID-19-JuBG § 1', 'ZPO', '179', '1. COVID-19-JuBG § 1', false],
      [
        'ZPO § 179 i.d.g.F. VwGVG § 28, BGBl. I Nr. 33/2013',
        'ZPO',
        '179',
        'VwGVG § 28, BGBl. I Nr. 33/2013',
        false,
      ],
    ] as const) {
      searchLegislation.mockClear();
      searchLegislation.mockResolvedValue(
        pageRefiled('search-brkons-celex.json', { abbreviation: expectedTitle }),
      );
      const res = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect(searchLegislation.mock.calls[0]?.[0], citation).toMatchObject({
        title: expectedTitle,
        sectionFrom: expectedSection,
      });
      const note = (res.structuredContent as { resolution_note: string }).resolution_note;
      expect(note, citation).toContain(
        `The entry also cites ${expectedOther} — look it up as its own citation.`,
      );
      if (expectVersion) {
        expect(note, citation).toContain('The version the cite names was not applied');
      } else {
        expect(note, citation).not.toContain('was not applied');
      }
      expectSameOnBothSurfaces(res);
    }

    // Finding 5 negative controls: real laws + comma-joined gazettes and switched-law BG stay norm searches
    for (const [citation, title, section, sectionType] of [
      ['DSG § 5, § 6 BGBl. I Nr. 165/1999', 'DSG', '5', 'Paragraph'],
      ['LVG § 1, § 2 BGBl. Nr. 172/1966', 'LVG', '1', 'Paragraph'],
      ['B-VG Art. 10, Art. 11 BGBl. Nr. 1/1930', 'B-VG', '10', 'Artikel'],
      ['BG § 5, § 28 VwGVG, BGBl. I Nr. 33/2013', 'BG', '5', 'Paragraph'],
    ] as const) {
      searchLegislation.mockClear();
      searchGazette.mockClear();
      searchLegislation.mockResolvedValue(zeroHits());
      const res = await runToolContract(risLookupCitation, {
        citation,
        kind: 'norm',
        in_force_as_of,
      });
      expect(searchGazette, citation).not.toHaveBeenCalled();
      expect(searchLegislation, citation).toHaveBeenCalled();
      expect(searchLegislation.mock.calls[0]?.[0], citation).toMatchObject({
        title,
        sectionFrom: section,
        sectionType,
      });
      expect((res.structuredContent as { guidance: string }).guidance, citation).not.toContain(
        'names only a generic act kind',
      );
      expectSameOnBothSurfaces(res);
    }
  });
});

describe('risLookupCitation — verify fix round (Findings 1–8)', () => {
  const in_force_as_of = '2026-12-22';

  describe('Finding 1 — LAW Art. N, § M <joiner> <section-first other law> and comma-less section-first joiners', () => {
    it.each<[string, string, string, string, string]>([
      [
        'GGG Art. 5, § 1 iVm § 28 VwGVG',
        'search-brkons-ggg-section-1.json',
        'GGG',
        '1',
        'The entry also cites § 28 VwGVG — look it up as its own citation.',
      ],
      [
        'GGG Art. 5, § 1 iVm § 28 VwGVG, § 29',
        'search-brkons-ggg-section-1.json',
        'GGG',
        '1',
        'The entry also cites § 28 VwGVG and VwGVG § 29 — look each up as its own citation.',
      ],
      [
        'DSG Art. 2, § 5 iVm § 28 VwGVG',
        'search-brkons-dsg-section-6.json',
        'DSG',
        '5',
        'The entry also cites § 28 VwGVG — look it up as its own citation.',
      ],
      [
        'GGG Art. 5, § 1 iVm Art. 9 B-VG',
        'search-brkons-ggg-section-1.json',
        'GGG',
        '1',
        'The entry also cites Art. 9 B-VG — look it up as its own citation.',
      ],
      [
        'GGG Art. 5, § 1 und § 28 VwGVG',
        'search-brkons-ggg-section-1.json',
        'GGG',
        '1',
        'The entry also cites § 28 VwGVG — look it up as its own citation.',
      ],
      [
        'DSG Art. 2, § 5 Abs. 1 iVm § 6 VwGVG',
        'search-brkons-dsg-section-6.json',
        'DSG',
        '5',
        'The entry also cites § 6 VwGVG — look it up as its own citation.',
      ],
      [
        'DSG § 5 iVm § 28 VwGVG',
        'search-brkons-dsg-section-6.json',
        'DSG',
        '5',
        'The entry also cites § 28 VwGVG — look it up as its own citation.',
      ],
      [
        'DSG § 5 iVm Art. 9 B-VG',
        'search-brkons-dsg-section-6.json',
        'DSG',
        '5',
        'The entry also cites Art. 9 B-VG — look it up as its own citation.',
      ],
      [
        'DSG § 5 Abs. 1 iVm § 28 Abs. 1 VwGVG',
        'search-brkons-dsg-section-6.json',
        'DSG',
        '5',
        'The entry also cites § 28 Abs. 1 VwGVG — look it up as its own citation.',
      ],
      [
        'GGG Art. V, § 1 iVm § 28 VwGVG',
        'search-brkons-ggg-section-1.json',
        'GGG',
        '1',
        'The entry also cites § 28 VwGVG — look it up as its own citation.',
      ],
      [
        'GGG, Art. 5, § 1 iVm § 28 VwGVG',
        'search-brkons-ggg-section-1.json',
        'GGG',
        '1',
        'The entry also cites § 28 VwGVG — look it up as its own citation.',
      ],
      [
        'DSG Art. 2, § 5 iVm § 6 und § 28 VwGVG',
        'search-brkons-dsg-section-6.json',
        'DSG',
        '5',
        'The entry also cites DSG Art 2 § 6 and § 28 VwGVG — look each up as its own citation.',
      ],
    ])(
      'merges lawless Art+§ head and captures joined section-first other law in "%s"',
      async (citation, fixture, title, section, expectedClause) => {
        searchLegislation.mockResolvedValue(page(fixture));
        const res = await runToolContract(risLookupCitation, { citation, in_force_as_of });
        expect(searchLegislation).toHaveBeenCalledTimes(1);
        expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
          title,
          sectionFrom: section,
          sectionTo: section,
          sectionType: 'Paragraph',
        });
        const note = (res.structuredContent as { resolution_note: string }).resolution_note;
        expect(note).toContain(expectedClause);
        expect(note).not.toContain('The remainder was not resolved');
        expectSameOnBothSurfaces(res);
      },
    );

    it('preserves ff / spaced-f / sub-provision list head semantics before joined other laws and miss fallback', async () => {
      searchLegislation.mockResolvedValue(page('search-brkons-dsg-section-6.json'));
      const ffJoined = await runToolContract(risLookupCitation, {
        citation: 'DSG § 5 ff iVm B-VG Art 9',
        in_force_as_of,
      });
      const ffNote = (ffJoined.structuredContent as { resolution_note: string }).resolution_note;
      expect(ffNote).toContain('The citation means “and following”.');
      expect(ffNote).toContain('The entry also cites B-VG Art 9 — look it up as its own citation.');
      expectSameOnBothSurfaces(ffJoined);

      searchLegislation.mockClear();
      searchLegislation.mockResolvedValue(zeroHits());
      const spacedF = await runToolContract(risLookupCitation, {
        citation: 'DSG § 5 f iVm B-VG Art 9',
        in_force_as_of,
      });
      // Spaced f tries 5f first, then retries 5 on miss
      expect(searchLegislation).toHaveBeenCalledTimes(2);
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
        title: 'DSG',
        sectionFrom: '5f',
      });
      expect(searchLegislation.mock.calls[1]?.[0]).toMatchObject({
        title: 'DSG',
        sectionFrom: '5',
      });
      expect((spacedF.structuredContent as { guidance: string }).guidance).toContain(
        'The entry also cites B-VG Art 9 — look it up as its own citation.',
      );
      expectSameOnBothSurfaces(spacedF);

      searchLegislation.mockClear();
      searchLegislation.mockResolvedValue(zeroHits());
      const missNested = await runToolContract(risLookupCitation, {
        citation: 'DSG Art. 2, § 5 iVm § 28 VwGVG',
        in_force_as_of,
      });
      // Nested Art. 2 § 5 performs 1 #185 Artikel fallback search on zero hits
      expect(searchLegislation).toHaveBeenCalledTimes(2);
      expect((missNested.structuredContent as { guidance: string }).guidance).toContain(
        'The entry also cites § 28 VwGVG — look it up as its own citation.',
      );
      expectSameOnBothSurfaces(missNested);
    });
  });

  describe('Finding 2 — . -chains with comma-less joined norms in first or later parts', () => {
    it.each<[string, string, string, string]>([
      [
        'DSG § 5 iVm 1. COVID-19-JuBG § 1. ZPO § 179',
        'DSG',
        '5',
        'The entry also cites 1. COVID-19-JuBG § 1 and ZPO § 179 — look each up as its own citation.',
      ],
      [
        'DSG § 5 iVm 7. ZPMRK Art 4. ZPO § 179',
        'DSG',
        '5',
        'The entry also cites 7. ZPMRK Art 4 and ZPO § 179 — look each up as its own citation.',
      ],
      [
        'DSG § 5 iVm B-VG Art 9. ZPO § 179',
        'DSG',
        '5',
        'The entry also cites B-VG Art 9 and ZPO § 179 — look each up as its own citation.',
      ],
      [
        'DSG § 5 iVm § 28 VwGVG. ZPO § 179',
        'DSG',
        '5',
        'The entry also cites § 28 VwGVG and ZPO § 179 — look each up as its own citation.',
      ],
      [
        'GGG Art. 5, § 1 iVm § 28 VwGVG. ZPO § 179',
        'GGG',
        '1',
        'The entry also cites § 28 VwGVG and ZPO § 179 — look each up as its own citation.',
      ],
      [
        'ZPO § 179. DSG § 5 iVm 1. COVID-19-JuBG § 1',
        'ZPO',
        '179',
        'The entry also cites DSG § 5 and 1. COVID-19-JuBG § 1 — look each up as its own citation.',
      ],
      [
        'ZPO § 179. DSG § 5 iVm § 28 VwGVG',
        'ZPO',
        '179',
        'The entry also cites DSG § 5 and § 28 VwGVG — look each up as its own citation.',
      ],
      [
        'DSG § 5 Abs 1 und 2. ZPO § 179',
        'DSG',
        '5',
        'The entry also cites ZPO § 179 — look it up as its own citation.',
      ],
      [
        'DSG § 5 bis 7. ZPO § 179',
        'DSG',
        '5',
        'The entry also cites ZPO § 179 — look it up as its own citation.',
      ],
      [
        'DSG § 5 Abs 1, 2 und 3. ZPO § 179',
        'DSG',
        '5',
        'The entry also cites ZPO § 179 — look it up as its own citation.',
      ],
      [
        'DSG § 5(1) und 2. ZPO § 179',
        'DSG',
        '5',
        'The entry also cites ZPO § 179 — look it up as its own citation.',
      ],
      [
        'DSG § 5 Abs 1 iVm 1. COVID-19-JuBG § 1. ZPO § 179',
        'DSG',
        '5',
        'The entry also cites 1. COVID-19-JuBG § 1 and ZPO § 179 — look each up as its own citation.',
      ],
      [
        'DSG § 5 a.F. iVm 1. COVID-19-JuBG § 1. ZPO § 179',
        'DSG',
        '5',
        'The entry also cites 1. COVID-19-JuBG § 1 and ZPO § 179 — look each up as its own citation.',
      ],
      [
        'StVO 1960 § 5 idF BGBl. I Nr. 122/2022 iVm KFG 1967 § 102. ZPO § 179',
        'StVO 1960',
        '5',
        'The entry also cites KFG 1967 § 102 and ZPO § 179 — look each up as its own citation.',
      ],
      [
        'DSG § 5 und 6. ZPO § 179',
        'DSG',
        '5',
        'The entry also cites ZPO § 179 — look it up as its own citation.',
      ],
      [
        'DSG §§ 5 und 6. ZPO § 179',
        'DSG',
        '5',
        'The entry also cites ZPO § 179 — look it up as its own citation.',
      ],
      [
        'DSG § 5a und 6. ZPO § 179',
        'DSG',
        '5a',
        'The entry also cites ZPO § 179 — look it up as its own citation.',
      ],
      [
        'ZPO § 179 u. 180. ZPO § 275',
        'ZPO',
        '179',
        'The entry also cites ZPO § 275 — look it up as its own citation.',
      ],
      [
        'ZPO § 179 iVm § 180 und 181. ZPO § 275',
        'ZPO',
        '179',
        'The entry also cites ZPO § 275 — look it up as its own citation.',
      ],
      [
        'ABGB § 1295, § 1296 und 1297. ZPO § 179',
        'ABGB',
        '1295',
        'The entry also cites ABGB § 1296 und 1297 and ZPO § 179 — look each up as its own citation.',
      ],
      [
        'DSG § 5 Abs 1 Z 1 bis 3 und 4. ZPO § 179',
        'DSG',
        '5',
        'The entry also cites ZPO § 179 — look it up as its own citation.',
      ],
      [
        'DSG § 5 Abs 1 bis 3 und 4. ZPO § 179',
        'DSG',
        '5',
        'The entry also cites ZPO § 179 — look it up as its own citation.',
      ],
      [
        'DSG § 5 Abs 1 und 2 sowie 3. ZPO § 179',
        'DSG',
        '5',
        'The entry also cites ZPO § 179 — look it up as its own citation.',
      ],
      [
        'DSG § 5 Abs 1) und 2. ZPO § 179',
        'DSG',
        '5',
        'The entry also cites ZPO § 179 — look it up as its own citation.',
      ],
    ])(
      'preserves all cited norms in . -chain "%s"',
      async (citation, title, section, expectedClause) => {
        const fixture =
          title === 'GGG'
            ? page('search-brkons-ggg-section-1.json')
            : title === 'ZPO' || title === 'StVO 1960' || title === 'ABGB'
              ? pageRefiled('search-brkons-celex.json', { abbreviation: title })
              : page('search-brkons-dsg-section-6.json');
        searchLegislation.mockResolvedValue(fixture);
        const res = await runToolContract(risLookupCitation, { citation, in_force_as_of });
        expect(searchLegislation).toHaveBeenCalledTimes(1);
        expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
          title,
          sectionFrom: section,
          sectionTo: section,
          sectionType: 'Paragraph',
        });
        const note = (res.structuredContent as { resolution_note: string }).resolution_note;
        expect(note).toContain(expectedClause);
        expect(note).not.toContain('The remainder was not resolved');
        expectSameOnBothSurfaces(res);
      },
    );

    it('keeps Artikel and post-version numeric continuations from fabricating ordinal laws in . -chains', async () => {
      searchLegislation.mockResolvedValue(
        pageRefiled('search-brkons-celex.json', { abbreviation: 'B-VG' }),
      );
      const artChain = await runToolContract(risLookupCitation, {
        citation: 'B-VG Art 9 und 10. ZPO § 179',
        in_force_as_of,
      });
      expect(searchLegislation).toHaveBeenCalledTimes(1);
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
        title: 'B-VG',
        sectionFrom: '9',
        sectionTo: '9',
        sectionType: 'Artikel',
      });
      expect((artChain.structuredContent as { resolution_note: string }).resolution_note).toContain(
        'The entry also cites ZPO § 179 — look it up as its own citation.',
      );
      expectSameOnBothSurfaces(artChain);

      searchLegislation.mockClear();
      searchLegislation.mockResolvedValue(page('search-brkons-dsg-section-6.json'));
      const afterVersion = await runToolContract(risLookupCitation, {
        citation: 'DSG § 5 idF BGBl. I Nr. 1/2020. B-VG Art 9 und 10. ZPO § 179',
        in_force_as_of,
      });
      expect(searchLegislation).toHaveBeenCalledTimes(1);
      expect(
        (afterVersion.structuredContent as { resolution_note: string }).resolution_note,
      ).toContain(
        'The entry also cites B-VG Art 9 und 10 and ZPO § 179 — look each up as its own citation.',
      );
      expectSameOnBothSurfaces(afterVersion);
    });
  });

  describe('Finding 3 — version clause before <WORD_JOINER> allows law-switching', () => {
    it.each<[string, string, string, 'Artikel' | 'Paragraph', string, boolean]>([
      [
        'StVO 1960 § 5 idF BGBl. I Nr. 122/2022 iVm KFG 1967 § 102, § 103',
        'StVO 1960',
        '5',
        'Paragraph',
        'The entry also cites KFG 1967 § 102 and KFG 1967 § 103 — look each up as its own citation.',
        true,
      ],
      [
        'DSG § 5, zuletzt geändert durch BGBl. I Nr. 70/2024 iVm B-VG Art 9, Art 10',
        'DSG',
        '5',
        'Paragraph',
        'The entry also cites B-VG Art 9 and B-VG Art 10 — look each up as its own citation.',
        true,
      ],
      [
        'DSG § 5 idF 2. ErwSchG iVm B-VG Art 9, Art 10',
        'DSG',
        '5',
        'Paragraph',
        'The entry also cites B-VG Art 9 and B-VG Art 10 — look each up as its own citation.',
        true,
      ],
      [
        'DSG § 5 idgF BGBl. I Nr. 70/2024 iVm B-VG Art 9, Art 10',
        'DSG',
        '5',
        'Paragraph',
        'The entry also cites B-VG Art 9 and B-VG Art 10 — look each up as its own citation.',
        true,
      ],
      [
        'DSG Art. 2 Abs. 1, § 28 VwGVG, zuletzt geändert durch BGBl. I Nr. 33/2013 iVm EMRK Art. 8, Art. 10',
        'DSG',
        '2',
        'Artikel',
        'The entry also cites § 28 VwGVG, zuletzt geändert durch BGBl. I Nr. 33/2013, EMRK Art. 8 and EMRK Art. 10 — look each up as its own citation.',
        false,
      ],
      [
        'DSG § 5 idF BGBl. I Nr. 70/2024 iVm B-VG, Art 9, Art 10',
        'DSG',
        '5',
        'Paragraph',
        'The entry also cites B-VG Art 9 and B-VG Art 10 — look each up as its own citation.',
        true,
      ],
      [
        'StVO 1960 § 5 idF BGBl. I Nr. 122/2022 iVm KFG 1967 § 102',
        'StVO 1960',
        '5',
        'Paragraph',
        'The entry also cites KFG 1967 § 102 — look it up as its own citation.',
        true,
      ],
      [
        'DSG § 5 idF BGBl. I Nr. 70/2024 und § 28 VwGVG, § 29',
        'DSG',
        '5',
        'Paragraph',
        'The entry also cites § 28 VwGVG and VwGVG § 29 — look each up as its own citation.',
        true,
      ],
      [
        'DSG § 5 idF BGBl. I Nr. 1/2020 und BGBl. I Nr. 2/2020 iVm B-VG Art 9, Art 10',
        'DSG',
        '5',
        'Paragraph',
        'The entry also cites B-VG Art 9 and B-VG Art 10 — look each up as its own citation.',
        true,
      ],
      [
        'DSG § 5 idgF iVm B-VG Art 9, BGBl. Nr. 1/1930',
        'DSG',
        '5',
        'Paragraph',
        'The entry also cites B-VG Art 9, BGBl. Nr. 1/1930 — look it up as its own citation.',
        false,
      ],
    ])(
      'switches active law past version clause in "%s"',
      async (citation, title, section, sectionType, expectedClause, expectVersionNote) => {
        searchLegislation.mockResolvedValue(
          title === 'DSG' && section === '2'
            ? page('search-brkons-nor40212006.json')
            : pageRefiled('search-brkons-celex.json', { abbreviation: title }),
        );
        const res = await runToolContract(risLookupCitation, { citation, in_force_as_of });
        expect(searchLegislation).toHaveBeenCalledTimes(1);
        expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
          title,
          sectionFrom: section,
          sectionTo: section,
          sectionType,
        });
        const note = (res.structuredContent as { resolution_note: string }).resolution_note;
        expect(note).toContain(expectedClause);
        if (expectVersionNote) {
          expect(note).toContain('The version the cite names was not applied');
        } else {
          expect(note).not.toContain('was not applied');
        }
        expectSameOnBothSurfaces(res);
      },
    );

    it('preserves version-clause negative controls (amending gazette lists, Art 10 idF 3. WÄG, AngG Roman Artikel)', async () => {
      searchLegislation.mockResolvedValue(
        pageRefiled('search-brkons-celex.json', { abbreviation: 'B-VG' }),
      );
      const art10 = await runToolContract(risLookupCitation, {
        citation: 'Art 10 Abs 1 B-VG idF 3. WÄG Art 2',
        in_force_as_of,
      });
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
        title: 'B-VG',
        sectionFrom: '10',
        sectionType: 'Artikel',
      });
      expect((art10.structuredContent as { resolution_note: string }).resolution_note).toContain(
        'The version the cite names was not applied',
      );
      expectSameOnBothSurfaces(art10);

      searchLegislation.mockClear();
      searchGazette.mockResolvedValue(page('search-bgblpdf-194-1961.json'));
      const angG = await runToolContract(risLookupCitation, {
        citation: 'AngG zuletzt geändert durch das BG 3.7.1975 BGBl 1975/418 ArtII Abs1',
        in_force_as_of,
      });
      expect(searchLegislation).not.toHaveBeenCalled();
      expect(searchGazette.mock.calls[0]?.[0]).toEqual({
        application: 'BgblPdf',
        number: '418/1975',
      });
      expect(angG.structuredContent).toMatchObject({ found: true, kind: 'gazette' });
      expectSameOnBothSurfaces(angG);

      // Amending act list after und inside idF does not switch active law
      for (const citation of [
        'DSG § 5 idF BGBl. I Nr. 1/2020 und 2. ErwSchG, § 6',
        'DSG § 5 idF BGBl. I Nr. 1/2020 und BGBl. I Nr. 2/2020 Art. 2, § 6',
      ]) {
        searchLegislation.mockClear();
        searchLegislation.mockResolvedValue(page('search-brkons-dsg-section-6.json'));
        const amendingBare = await runToolContract(risLookupCitation, {
          citation,
          in_force_as_of,
        });
        expect(
          (amendingBare.structuredContent as { resolution_note: string }).resolution_note,
          citation,
        ).toContain('The entry also cites DSG § 6 — look it up as its own citation.');
        expectSameOnBothSurfaces(amendingBare);
      }
    });
  });

  describe('Finding 4 — dotted a.F./n.F. and i.d.g.F./idgF. before <WORD_JOINER>', () => {
    it.each<[string, string, boolean]>([
      [
        'DSG § 5 a.F. iVm B-VG Art 9, Art 10',
        'The entry also cites B-VG Art 9 and B-VG Art 10 — look each up as its own citation.',
        true,
      ],
      [
        'DSG § 5 a.F. bzw. GGG Art 5 § 1, Art 10',
        'The entry also cites GGG Art 5 § 1 and GGG Art 10 — look each up as its own citation.',
        true,
      ],
      [
        'DSG § 5 a. F. iVm B-VG Art 9, Art 10',
        'The entry also cites B-VG Art 9 and B-VG Art 10 — look each up as its own citation.',
        true,
      ],
      [
        'DSG § 5 n.F. iVm B-VG Art 9',
        'The entry also cites B-VG Art 9 — look it up as its own citation.',
        true,
      ],
      [
        'DSG § 5 a.F. in Verbindung mit der 1. COVID-19-NotMV § 1, § 2',
        'The entry also cites 1. COVID-19-NotMV § 1 and 1. COVID-19-NotMV § 2 — look each up as its own citation.',
        true,
      ],
      [
        'DSG § 5 i.d.g.F. iVm B-VG Art 9, Art 10',
        'The entry also cites B-VG Art 9 and B-VG Art 10 — look each up as its own citation.',
        false,
      ],
      [
        'DSG § 5 idgF. bzw. GGG Art 5 § 1, Art 10',
        'The entry also cites GGG Art 5 § 1 and GGG Art 10 — look each up as its own citation.',
        false,
      ],
      [
        'DSG § 5 i.d.j.g.F. iVm B-VG Art 9, Art 10',
        'The entry also cites B-VG Art 9 and B-VG Art 10 — look each up as its own citation.',
        false,
      ],
      [
        'DSG § 5 idjgF. iVm B-VG Art 9, Art 10',
        'The entry also cites B-VG Art 9 and B-VG Art 10 — look each up as its own citation.',
        false,
      ],
      [
        'DSG § 5 i. d. g. F. iVm B-VG Art 9, Art 10',
        'The entry also cites B-VG Art 9 and B-VG Art 10 — look each up as its own citation.',
        false,
      ],
      [
        'DSG § 5 a.F. i.V.m. der 1. COVID-19-NotMV § 1, § 2',
        'The entry also cites 1. COVID-19-NotMV § 1 and 1. COVID-19-NotMV § 2 — look each up as its own citation.',
        true,
      ],
      [
        'DSG § 5 i.d.g.F. BGBl. I Nr. 70/2024 iVm B-VG Art 9, Art 10',
        'The entry also cites B-VG Art 9 and B-VG Art 10 — look each up as its own citation.',
        true,
      ],
    ])(
      'keeps "%s" from splitting at dotted version marker before word joiner',
      async (citation, expectedClause, expectVersionNote) => {
        searchLegislation.mockResolvedValue(page('search-brkons-dsg-section-6.json'));
        const res = await runToolContract(risLookupCitation, { citation, in_force_as_of });
        expect(searchLegislation).toHaveBeenCalledTimes(1);
        expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
          title: 'DSG',
          sectionFrom: '5',
          sectionTo: '5',
          sectionType: 'Paragraph',
        });
        const note = (res.structuredContent as { resolution_note: string }).resolution_note;
        expect(note).toContain(expectedClause);
        if (expectVersionNote) {
          expect(note).toContain('The version the cite names was not applied');
        } else {
          expect(note).not.toContain('was not applied');
        }
        expectSameOnBothSurfaces(res);
      },
    );
  });

  describe('Finding 5 — comma-joined generic act-kind + gazette under forced kind: "norm"', () => {
    it.each<[string, string, string]>([
      ['BG § 5, § 6 BGBl. Nr. 51/1991', 'BG', 'citation: "BGBl. Nr. 51/1991"'],
      ['Bundesgesetz § 5, § 6 BGBl. Nr. 51/1991', 'Bundesgesetz', 'citation: "BGBl. Nr. 51/1991"'],
      ['BG § 5, § 6, BGBl. Nr. 51/1991', 'BG', 'citation: "BGBl. Nr. 51/1991"'],
      [
        'Verordnung § 2, § 3 BGBl. II Nr. 459/2006',
        'Verordnung',
        'citation: "BGBl. II Nr. 459/2006"',
      ],
      [
        '§ 5, § 6 des Bundesgesetzes BGBl. Nr. 51/1991',
        'Bundesgesetz',
        'citation: "BGBl. Nr. 51/1991"',
      ],
      ['§ 5, § 6 BG, BGBl. Nr. 51/1991', 'BG', 'citation: "BGBl. Nr. 51/1991"'],
    ])(
      'looks up only the first provision by publication on "%s" under kind: "norm"',
      async (citation, expectedActKind, expectedOffer) => {
        searchLegislation.mockResolvedValue(zeroHits());
        searchGazette.mockClear();
        const res = await runToolContract(risLookupCitation, {
          citation,
          kind: 'norm',
          in_force_as_of,
        });
        expect(searchLegislation).toHaveBeenCalledTimes(1);
        expect(searchLegislation.mock.calls[0]?.[0]).not.toHaveProperty('title');
        expect(searchGazette).not.toHaveBeenCalled();
        expect(res.structuredContent).toMatchObject({ found: false, kind: 'norm' });
        const guidance = (res.structuredContent as { guidance: string }).guidance;
        expect(guidance).toContain(`("${expectedActKind}")`);
        expect(guidance).toContain(expectedOffer);
        expectSameOnBothSurfaces(res);
      },
    );
  });

  describe('Finding 6 — 2-digit enactment years on dated generic act-kinds', () => {
    it.each<[string, Record<string, unknown>, string]>([
      [
        '§ 5 des Bundesgesetzes vom 12.12.90, BGBl. Nr. 51/1991',
        { application: 'BgblPdf', number: '51/1991' },
        'Bundesgesetz vom 12.12.90',
      ],
      [
        '§ 5 des Bundesgesetzes vom 28.02.03, BGBl. I Nr. 10/2003',
        { application: 'BgblPdf', number: '10/2003', part: 'part1' },
        'Bundesgesetz vom 28.02.03',
      ],
      [
        '§ 1 BG v. 3.7.75, BGBl. Nr. 418/1975',
        { application: 'BgblPdf', number: '418/1975' },
        'BG v. 3.7.75',
      ],
      [
        '§ 5 des Bundesgesetzes vom 12. Dezember 90, BGBl. Nr. 51/1991',
        { application: 'BgblPdf', number: '51/1991' },
        'Bundesgesetz vom 12. Dezember 90',
      ],
    ])(
      'tries the gazette for "%s" only under auto after the provision misses',
      async (citation, expectedGazette, expectedActKind) => {
        searchLegislation.mockResolvedValue(zeroHits());
        searchGazette.mockClear();
        searchGazette.mockResolvedValue(page('search-bgblpdf-194-1961.json'));
        const autoRes = await runToolContract(risLookupCitation, { citation, in_force_as_of });
        expect(searchLegislation).toHaveBeenCalledTimes(1);
        expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
          gazetteNumber: expectedGazette.number,
        });
        expect(searchLegislation.mock.calls[0]?.[0]).not.toHaveProperty('title');
        expect(searchGazette).toHaveBeenCalledTimes(1);
        expect(searchGazette.mock.calls[0]?.[0]).toEqual(expectedGazette);
        expect(autoRes.structuredContent).toMatchObject({ found: true, kind: 'gazette' });
        expectSameOnBothSurfaces(autoRes);

        searchLegislation.mockClear();
        searchGazette.mockClear();
        const normRes = await runToolContract(risLookupCitation, {
          citation,
          kind: 'norm',
          in_force_as_of,
        });
        expect(searchLegislation).toHaveBeenCalledTimes(1);
        expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
          gazetteNumber: expectedGazette.number,
        });
        expect(searchLegislation.mock.calls[0]?.[0]).not.toHaveProperty('title');
        expect(searchGazette).not.toHaveBeenCalled();
        expect(normRes.structuredContent).toMatchObject({
          found: false,
          kind: 'norm',
          guidance: expect.stringContaining(`("${expectedActKind}")`),
        });
        expectSameOnBothSurfaces(normRes);
      },
    );

    it('rejects 1-digit and 3-digit years in enactment dates', async () => {
      for (const citation of [
        '§ 5 des Bundesgesetzes vom 12.12.9, BGBl. Nr. 51/1991',
        '§ 5 des Bundesgesetzes vom 12.12.990, BGBl. Nr. 51/1991',
      ]) {
        searchLegislation.mockClear();
        searchGazette.mockClear();
        searchLegislation.mockResolvedValue(zeroHits());
        const res = await lookup({ citation, in_force_as_of });
        expect(searchGazette, citation).not.toHaveBeenCalled();
        expect(searchLegislation, citation).toHaveBeenCalled();
        expect(res.kind, citation).toBe('norm');
      }
    });
  });

  describe('Generic act-kind miss notices and LGBl state hint', () => {
    it('reports ranges, following provisions and separate laws after a provision miss', async () => {
      searchLegislation.mockResolvedValue(zeroHits());
      const undRes = await runToolContract(risLookupCitation, {
        citation: '§ 5 und § 6 des Bundesgesetzes BGBl. Nr. 51/1991',
        kind: 'norm',
        in_force_as_of,
      });
      expect(searchLegislation).toHaveBeenCalledTimes(1);
      const undGuidance = (undRes.structuredContent as { guidance: string }).guidance;
      expect(undGuidance).toContain('§ 5 ("Bundesgesetz") was not resolved');
      expect(undGuidance).toContain('citation: "BGBl. Nr. 51/1991".');
      expect(undGuidance).toContain('The remainder was not resolved: und § 6');
      expectSameOnBothSurfaces(undRes);

      const ffRes = await runToolContract(risLookupCitation, {
        citation: '§ 5 ff des Bundesgesetzes BGBl. Nr. 51/1991',
        kind: 'norm',
        in_force_as_of,
      });
      const ffGuidance = (ffRes.structuredContent as { guidance: string }).guidance;
      expect(ffGuidance).toContain('and following');
      expectSameOnBothSurfaces(ffRes);

      const withOther = await runToolContract(risLookupCitation, {
        citation: '§ 5 des Bundesgesetzes BGBl. Nr. 51/1991 iVm § 6 DSG',
        kind: 'norm',
        in_force_as_of,
      });
      const otherGuidance = (withOther.structuredContent as { guidance: string }).guidance;
      expect(otherGuidance).toContain(
        'The entry also cites § 6 DSG — look it up as its own citation.',
      );
      expectSameOnBothSurfaces(withOther);
    });

    it('adds "and a state hint" when offering an unmarked LGBl. without a state hint', async () => {
      searchLegislation.mockClear();
      const res = await runToolContract(risLookupCitation, {
        citation: '§ 5 des Gesetzes LGBl. Nr. 59/1995',
        kind: 'norm',
        in_force_as_of,
      });
      expect(searchLegislation).not.toHaveBeenCalled();
      const guidance = (res.structuredContent as { guidance: string }).guidance;
      expect(guidance).toContain(
        'To look up the cited gazette issue directly, call ris_lookup_citation with citation: "LGBl. Nr. 59/1995" and a state hint.',
      );
      expectSameOnBothSurfaces(res);

      // State-marked LGBlNÖ needs no state hint even when state is omitted
      searchLegislation.mockResolvedValue(zeroHits());
      const markedRes = await runToolContract(risLookupCitation, {
        citation: '§ 5 des Gesetzes LGBlNÖ Nr. 72/2016',
        kind: 'norm',
        in_force_as_of,
      });
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
        state: 'niederoesterreich',
        gazetteNumber: '72/2016',
      });
      const markedGuidance = (markedRes.structuredContent as { guidance: string }).guidance;
      expect(markedGuidance).toContain(
        'To look up the cited gazette issue directly, call ris_lookup_citation with citation: "LGBlNÖ Nr. 72/2016".',
      );
      expect(markedGuidance).not.toContain('and a state hint');
      expectSameOnBothSurfaces(markedRes);

      // Composed: comma-joined / dated LGBl without state hint under forced norm
      searchLegislation.mockClear();
      const composed = await runToolContract(risLookupCitation, {
        citation: '§ 5, § 6 des Bundesgesetzes vom 12.12.90, LGBl. Nr. 59/1995',
        kind: 'norm',
        in_force_as_of,
      });
      expect(searchLegislation).not.toHaveBeenCalled();
      const composedGuidance = (composed.structuredContent as { guidance: string }).guidance;
      expect(composedGuidance).toContain('("Bundesgesetz vom 12.12.90")');
      expect(composedGuidance).toContain('citation: "LGBl. Nr. 59/1995" and a state hint.');
      expect(composedGuidance).toContain('§ 6');
      expect(composedGuidance).not.toContain('Only the first provision was searched');
      expectSameOnBothSurfaces(composed);

      // Regular norm miss with unmarked LGBl. and no state hint also includes "and a state hint"
      searchLegislation.mockResolvedValue(zeroHits());
      const normMiss = await runToolContract(risLookupCitation, {
        citation: '§ 999 Stmk. BauG, LGBl. Nr. 59/1995',
        in_force_as_of,
      });
      expect((normMiss.structuredContent as { guidance: string }).guidance).toContain(
        'To look up the cited gazette issue directly, call ris_lookup_citation with citation: "LGBl. Nr. 59/1995" and a state hint.',
      );
      expectSameOnBothSurfaces(normMiss);
    });
  });

  describe('Finding 8 — i.d.g.F. bridged by article + ordinal amending act before gazette in . -chains', () => {
    it.each([
      'ZPO § 179 i.d.g.F. des 3. WÄG BGBl. I Nr. 86/2026. ZPO § 275',
      'ZPO § 179 idgF. des 3. WÄG BGBl. I Nr. 86/2026. ZPO § 275',
      'ZPO § 179 i.d.j.g.F. des 3. WÄG BGBl. I Nr. 86/2026. ZPO § 275',
      'ZPO § 179 i.d.g.F. der 3. Novelle BGBl. I Nr. 86/2026. ZPO § 275',
      'ZPO § 179 i.d.g.F. des 2. ErwSchG, BGBl. I Nr. 59/2017. ZPO § 275',
      'ZPO § 179 i.d.g.F. des 2. ErwSchG vom 25.4.2017, BGBl. I Nr. 59/2017. ZPO § 275',
    ])('keeps "%s" intact through the amending gazette with versionCited', async (citation) => {
      searchLegislation.mockResolvedValue(
        pageRefiled('search-brkons-celex.json', { abbreviation: 'ZPO' }),
      );
      const res = await runToolContract(risLookupCitation, { citation, in_force_as_of });
      expect(searchLegislation).toHaveBeenCalledTimes(1);
      expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
        title: 'ZPO',
        sectionFrom: '179',
        sectionTo: '179',
      });
      const note = (res.structuredContent as { resolution_note: string }).resolution_note;
      expect(note).toContain('The version the cite names was not applied');
      expect(note).toContain('The entry also cites ZPO § 275 — look it up as its own citation.');
      expectSameOnBothSurfaces(res);
    });

    it('composes ordinal-bridged i.d.g.F. with iVm and keeps non-gazette / provision-bearing chains split', async () => {
      searchLegislation.mockResolvedValue(
        pageRefiled('search-brkons-celex.json', { abbreviation: 'ZPO' }),
      );
      const composed = await runToolContract(risLookupCitation, {
        citation: 'ZPO § 179 i.d.g.F. des 3. WÄG BGBl. I Nr. 86/2026 iVm B-VG Art 9. ZPO § 275',
        in_force_as_of,
      });
      const composedNote = (composed.structuredContent as { resolution_note: string })
        .resolution_note;
      expect(composedNote).toContain('The version the cite names was not applied');
      expect(composedNote).toContain(
        'The entry also cites B-VG Art 9 and ZPO § 275 — look each up as its own citation.',
      );
      expectSameOnBothSurfaces(composed);

      for (const [citation, expectedOther] of [
        [
          'ZPO § 179 i.d.g.F. des 1. COVID-19-JuBG § 1, BGBl. I Nr. 24/2020',
          'des 1. COVID-19-JuBG § 1, BGBl. I Nr. 24/2020',
        ],
        [
          'ZPO § 179 i.d.g.F. des 3. WÄG. VwGVG § 28, BGBl. I Nr. 33/2013',
          'des 3. WÄG. VwGVG § 28, BGBl. I Nr. 33/2013',
        ],
      ] as const) {
        searchLegislation.mockClear();
        searchLegislation.mockResolvedValue(
          pageRefiled('search-brkons-celex.json', { abbreviation: 'ZPO' }),
        );
        const res = await runToolContract(risLookupCitation, { citation, in_force_as_of });
        const note = (res.structuredContent as { resolution_note: string }).resolution_note;
        expect(note, citation).toContain(expectedOther);
        expect(note, citation).not.toContain('was not applied');
        expectSameOnBothSurfaces(res);
      }
    });
  });

  describe('Linear-time timing bounds (Findings 1–8)', () => {
    it.each<[string, (n: number) => string]>([
      [
        'repeated " iVm § 1" after Art. 5, § 1',
        (n) => `GGG Art. 5, § 1${' iVm § 1'.repeat(Math.floor(n / 8))} VwGVG`,
      ],
      [
        'repeated "idF BGBl. I Nr. 1/2020 iVm " in joined segment',
        (n) =>
          `DSG § 5 ${'idF BGBl. I Nr. 1/2020 iVm '.repeat(Math.floor(n / 27))}B-VG Art 9, Art 10`,
      ],
      [
        'repeated " a.F. iVm " in chain',
        (n) => `DSG § 5${' a.F. iVm '.repeat(Math.floor(n / 10))}B-VG Art 9, Art 10`,
      ],
      [
        'repeated "i.d.g.F. des 3. " in chain',
        (n) => `ZPO § 179 ${'i.d.g.F. des 3. '.repeat(Math.floor(n / 16))}ZPO § 275`,
      ],
      [
        'repeated "vom 12.12.90 " before gazette',
        (n) => `§ 5 ${'Bundesgesetz vom 12.12.90 '.repeat(Math.floor(n / 26))}BGBl. Nr. 51/1991`,
      ],
      [
        'LF breaks inside repeated version-clause joiners',
        (n) => `DSG § 5 ${'idF BGBl. I Nr. 1/2020 iVm '.repeat(Math.floor(n / 27))}\nB-VG Art 9`,
      ],
      [
        'CRLF breaks inside ordinal-bridged i.d.g.F. chain',
        (n) =>
          `ZPO § 179 i.d.g.F.${'  \r\n'.repeat(Math.floor(n / 4))}des 3. WÄG BGBl. I Nr. 86/2026. ZPO § 275`,
      ],
    ])('stays linear (fix round): %s', { timeout: 0 }, async (_shape, build) => {
      searchLegislation.mockResolvedValue(zeroHits());
      searchGazette.mockResolvedValue(zeroHits());
      await expectLinearResolution(build, {}, 1_250);
    });

    it('stays linear (5k–320k, fix round): long token before und 1. in . -chain', {
      timeout: 0,
    }, async () => {
      searchLegislation.mockResolvedValue(zeroHits());
      await expectLinearResolution(
        (n) => `DSG § 5 ${'A'.repeat(n)} und 1. COVID-19-JuBG § 1. ZPO § 179`,
        {},
      );
    });

    it('stays linear (5k–320k, fix round): long token inside ordinal-bridged i.d.g.F. chain', {
      timeout: 0,
    }, async () => {
      searchLegislation.mockResolvedValue(zeroHits());
      await expectLinearResolution(
        (n) => `ZPO § 179 i.d.g.F. des 3. ${'A'.repeat(n)} BGBl. I Nr. 86/2026. ZPO § 275`,
        {},
      );
    });
  });
});
