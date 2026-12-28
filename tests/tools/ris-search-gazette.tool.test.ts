/**
 * @fileoverview Tests for the ris_search_gazette tool — local scope/filter guards
 * (rejected before any network call), the Vbl non-Tirol short-circuit, federal
 * era-tier routing, state_era series routing, error-contract mapping, zero-hit
 * notices, and record-mapping/format() parity across the five gazette scopes
 * (federal, state, district, municipal, legacy state). The RIS service module is
 * mocked so the suite is fully offline; success-path fixtures are run through the
 * real normalizer so results stay realistic.
 * @module tests/tools/ris-search-gazette.tool.test
 */

import { readFileSync } from 'node:fs';

import {
  JsonRpcErrorCode,
  McpError,
  serviceUnavailable,
  timeout,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { risSearchGazette } from '@/mcp-server/tools/definitions/ris-search-gazette.tool.js';
import { parseSearchResponse } from '@/services/ris/normalizer.js';
import { buildGazetteRequest, type GazetteSearchParams } from '@/services/ris/request-builder.js';
import type { RisSearchResult } from '@/services/ris/types.js';

import {
  answerByTotal,
  contentText,
  contractError,
  expectArgumentRejection,
  expectReadBack,
  expectSharedBudget,
  expectUnansweredCheck,
  HOSTILE_TEXT,
  hostileHit,
  linkDestinations,
  PAGE_ONE,
  readCommonMark,
  stringLeaves,
  successNotice,
  type TotalOf,
  WEB_URL,
  type WireError,
} from './_wire.js';

const { searchGazette } = vi.hoisted(() => ({ searchGazette: vi.fn() }));

vi.mock('@/services/ris/ris-service.js', () => ({
  getRisService: () => ({ searchGazette }),
}));

function fixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`../fixtures/ris/${name}`, import.meta.url), 'utf8'));
}

/** Await a handler call expected to reject, and narrow the rejection to an McpError. */
async function captureError(result: unknown | Promise<unknown>): Promise<McpError> {
  const err = await Promise.resolve(result).catch((e: unknown) => e);
  if (!(err instanceof McpError)) throw new Error('unreachable — expected an McpError');
  return err;
}

beforeEach(() => {
  searchGazette.mockReset();
});

it('suggests an umlaut spelling on a miss without changing the request (#164)', async () => {
  searchGazette.mockResolvedValue(parseSearchResponse(fixture('search-zero-hits.json')));
  const result = await runToolContract(risSearchGazette, { query: 'Aerzte*' });
  expect(searchGazette).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(searchGazette.mock.calls[0]![0])).toContain('Aerzte*');
  expect(result.structuredContent).toMatchObject({ notice: expect.stringContaining('Ärzte*') });
  expect(readCommonMark(contentText(result))).toContain('Ärzte*');
});

it('searches a typographic phrase with straight quotes and reports it once (#157)', async () => {
  searchGazette.mockResolvedValue(parseSearchResponse(fixture('search-zero-hits.json')));
  const result = await runToolContract(risSearchGazette, {
    scope: 'federal',
    query: '„höhere Gewalt“ UND "mehr Geld"',
  });
  expect(searchGazette).toHaveBeenCalledTimes(1);
  expect(searchGazette.mock.calls[0]![0]).toMatchObject({
    query: '"höhere Gewalt" UND "mehr Geld"',
  });
  expect(result.structuredContent).toMatchObject({
    notice: expect.stringContaining('straight double quotes'),
  });
  expect(contentText(result).match(/straight double quotes/g)).toHaveLength(1);
});

it('offers a spelling hint only for the field actually applied to BgblAlt (#164)', async () => {
  searchGazette.mockResolvedValue(parseSearchResponse(fixture('search-zero-hits.json')));
  const args = { query: 'Aerzte', published_from: '1930-01-01', published_to: '1930-12-31' };
  const routed = await runToolContract(risSearchGazette, args);
  expect(contentText(routed)).toContain('Ärzte');
  const ignored = await runToolContract(risSearchGazette, { ...args, title: 'Gesetz' });
  expect(contentText(ignored)).not.toContain('Ärzte');
});

it('leaves quote syntax intact on the BgblAlt title route (#157)', async () => {
  searchGazette.mockResolvedValue(parseSearchResponse(fixture('search-zero-hits.json')));
  const result = await runToolContract(risSearchGazette, {
    query: '„höhere Gewalt“',
    published_from: '1930-01-01',
    published_to: '1930-12-31',
  });
  expect(searchGazette.mock.calls[0]![0]).toMatchObject({
    application: 'BgblAlt',
    title: '„höhere Gewalt“',
  });
  expect(contentText(result)).not.toContain('straight double quotes');
});

describe('risSearchGazette — local guards (no service call)', () => {
  it('rejects part combined with a non-federal scope', async () => {
    const ctx = createMockContext({ errors: risSearchGazette.errors });
    const input = risSearchGazette.input.parse({ scope: 'wien', part: 'part1' });
    const err = await captureError(risSearchGazette.handler(input, ctx));
    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.data).toMatchObject({ reason: 'scope_filter_mismatch' });
    expect(err.message).toContain('part applies only to scope: federal');
    expect(err.message).toContain("scope: 'wien'");
    expect(searchGazette).not.toHaveBeenCalled();
  });

  it('rejects series combined with scope: federal', async () => {
    const ctx = createMockContext({ errors: risSearchGazette.errors });
    const input = risSearchGazette.input.parse({ scope: 'federal', series: 'law_gazette' });
    const err = await captureError(risSearchGazette.handler(input, ctx));
    expect(err.data).toMatchObject({ reason: 'scope_filter_mismatch' });
    expect(err.message).toContain('series applies only to a state scope');
    expect(err.message).toContain("scope: 'federal'");
    expect(searchGazette).not.toHaveBeenCalled();
  });

  it('rejects state_era combined with a non-state scope', async () => {
    const ctx = createMockContext({ errors: risSearchGazette.errors });
    const input = risSearchGazette.input.parse({ scope: 'district', state_era: 'legacy' });
    const err = await captureError(risSearchGazette.handler(input, ctx));
    expect(err.data).toMatchObject({ reason: 'scope_filter_mismatch' });
    expect(err.message).toContain('state_era applies only to a state scope');
    expect(err.message).toContain("scope: 'district'");
    expect(searchGazette).not.toHaveBeenCalled();
  });

  // Vbl is authentic-only (documentClass: authentic_promulgation) — there is no archival
  // ordinance-gazette application to route to, so the pair is rejected rather than arbitrated.
  // Before state_era, the equivalent input silently resolved to Vbl and discarded the flag.
  it('rejects series: ordinance_gazette combined with state_era: legacy', async () => {
    const ctx = createMockContext({ errors: risSearchGazette.errors });
    const input = risSearchGazette.input.parse({
      scope: 'tirol',
      series: 'ordinance_gazette',
      state_era: 'legacy',
    });
    const err = await captureError(risSearchGazette.handler(input, ctx));
    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.data).toMatchObject({ reason: 'scope_filter_mismatch' });
    expect(err.message).toContain("state_era: 'legacy' cannot be combined with");
    expect(err.message).toContain("series: 'ordinance_gazette'");
    expect(searchGazette).not.toHaveBeenCalled();
  });

  it('rejects district_authority combined with a non-district scope', async () => {
    const ctx = createMockContext({ errors: risSearchGazette.errors });
    const input = risSearchGazette.input.parse({
      scope: 'municipal',
      district_authority: 'Bezirkshauptmannschaft Liezen',
    });
    const err = await captureError(risSearchGazette.handler(input, ctx));
    expect(err.data).toMatchObject({ reason: 'scope_filter_mismatch' });
    expect(err.message).toContain('district_authority applies only to scope: district');
    expect(err.message).toContain("scope: 'municipal'");
    expect(searchGazette).not.toHaveBeenCalled();
  });

  it('rejects municipality combined with scope: federal', async () => {
    const ctx = createMockContext({ errors: risSearchGazette.errors });
    const input = risSearchGazette.input.parse({ scope: 'federal', municipality: 'Graz' });
    const err = await captureError(risSearchGazette.handler(input, ctx));
    expect(err.data).toMatchObject({ reason: 'scope_filter_mismatch' });
    expect(err.message).toContain('municipality applies only to scope: municipal');
    expect(err.message).toContain("scope: 'federal'");
    expect(searchGazette).not.toHaveBeenCalled();
  });

  it('rejects issuer combined with a state law-gazette scope (names the law_gazette default)', async () => {
    const ctx = createMockContext({ errors: risSearchGazette.errors });
    const input = risSearchGazette.input.parse({ scope: 'tirol', issuer: 'BMF' });
    const err = await captureError(risSearchGazette.handler(input, ctx));
    expect(err.data).toMatchObject({ reason: 'scope_filter_mismatch' });
    expect(err.message).toContain('issuer applies only to federal or ordinance gazettes');
    expect(err.message).toContain("scope: 'tirol'");
    expect(err.message).toContain('with law_gazette');
    expect(searchGazette).not.toHaveBeenCalled();
  });

  it('rejects issuer combined with a non-federal, non-state scope (no law_gazette suffix)', async () => {
    const ctx = createMockContext({ errors: risSearchGazette.errors });
    const input = risSearchGazette.input.parse({ scope: 'district', issuer: 'BMF' });
    const err = await captureError(risSearchGazette.handler(input, ctx));
    expect(err.data).toMatchObject({ reason: 'scope_filter_mismatch' });
    expect(err.message).toContain('issuer applies only to federal or ordinance gazettes');
    expect(err.message).toContain("scope: 'district'");
    expect(err.message).not.toContain('law_gazette');
    expect(searchGazette).not.toHaveBeenCalled();
  });
});

describe('risSearchGazette — Bundesland filter', () => {
  it('preserves the municipality request value when state is omitted', async () => {
    const page = parseSearchResponse(fixture('search-gra.json'));
    searchGazette.mockResolvedValue(page);
    const result = await runToolContract(risSearchGazette, {
      scope: 'municipal',
      municipality: 'Aurolz*',
    });
    expect(result.isError).not.toBe(true);
    const [params] = searchGazette.mock.calls[0]!;
    expect(buildGazetteRequest(params).params).toMatchObject({ Gemeinde: 'Aurolz*' });
    expect(params).not.toHaveProperty('state');
  });

  it('omits broken Oberösterreich Bundesland and discards other states on later pages', async () => {
    const page = parseSearchResponse(fixture('search-gra.json'));
    const tyrolHit = { ...page.hits[0]!, metadata: { ...page.hits[0]!.metadata, state: 'Tirol' } };
    searchGazette.mockResolvedValue({ ...page, hits: [tyrolHit], page: 2, total: 30 });

    const result = await runToolContract(risSearchGazette, {
      scope: 'municipal',
      state: 'Upper Austria' as never,
      municipality: 'Innsbruck',
      page: 2,
      page_size: 10,
    });
    expect(result.isError).not.toBe(true);
    const [params] = searchGazette.mock.calls[0]!;
    expect(buildGazetteRequest(params).params).toMatchObject({ Gemeinde: 'Innsbruck' });
    expect(params).not.toHaveProperty('state');
    expect(result.structuredContent).toMatchObject({
      results: [],
      totalCount: 30,
      page: 2,
      truncated: true,
      notice: expect.stringContaining('tirol'),
    });
    expect(contentText(result)).toContain('tirol');
  });

  it.each([
    ['district', 'Lower Austria', 'Niederösterreich'],
    ['district', 'Kärnten', 'Kärnten'],
    ['municipal', 'Tyrol', 'Tirol'],
    ['municipal', 'Vorarlberg', 'Vorarlberg'],
    ['municipal', 'Burgenland', 'Burgenland'],
  ] as const)('sends the %s state %s upstream as %s', async (scope, state, spelling) => {
    searchGazette.mockResolvedValue({ hits: [], page: 1, pageSize: 20, total: 0 });
    const result = await runToolContract(risSearchGazette, { scope, state: state as never });
    expect(result.structuredContent).toMatchObject({ results: [], totalCount: 0 });
    expect(contentText(result)).toContain('0 gazette entries matched');
    const [params] = searchGazette.mock.calls[0]!;
    expect(buildGazetteRequest(params).params).toMatchObject({ Bundesland: spelling });
  });

  it.each([
    [{ scope: 'federal', state: 'tirol' }, 'state applies only'],
    [{ scope: 'tirol', state: 'tirol' }, 'state applies only'],
    [{ scope: 'municipal', state: 'oberoesterreich' }, 'Set municipality'],
  ] as const)('rejects unsupported state combinations %j locally', async (input, message) => {
    const result = await runToolContract(risSearchGazette, input);
    expect(result.structuredContent).toMatchObject({
      error: {
        message: expect.stringContaining(message),
        data: {
          reason: 'scope_filter_mismatch',
          recovery: { hint: expect.stringContaining('municipality') },
        },
      },
    });
    expect(contentText(result)).toContain(message);
    expect(searchGazette).not.toHaveBeenCalled();
  });

  it('rejects an invalid state name before calling RIS', async () => {
    const result = await runToolContract(risSearchGazette, {
      scope: 'district',
      state: 'Austria' as never,
    });
    expectArgumentRejection(result, ['state', 'oberoesterreich']);
    expect(searchGazette).not.toHaveBeenCalled();
  });

  it('prefers recognized state metadata and excludes unknown state even on a complete page', async () => {
    const hit = parseSearchResponse(fixture('search-gra.json')).hits[0];
    if (hit?.metadata.controller !== 'Gemeinden') throw new Error('Expected a GrA fixture');
    const fallback = {
      ...hit,
      documentNumber: 'GEMREA_OB_41203_20260703_4',
      metadata: { ...hit.metadata, state: undefined },
    };
    const other = {
      ...hit,
      documentNumber: 'GEMREA_OB_41203_20260703_5',
      metadata: { ...hit.metadata, state: 'Tirol' },
    };
    const unknown = {
      ...hit,
      documentNumber: 'GEMREA_ZZ_41203_20260703_6',
      metadata: { ...hit.metadata, state: 'Unbekannt' },
    };
    searchGazette.mockResolvedValue({
      hits: [hit, fallback, other, unknown],
      page: 1,
      pageSize: 10,
      total: 4,
    });
    const result = await runToolContract(risSearchGazette, {
      scope: 'municipal',
      state: 'oberoesterreich',
      municipality: 'Aurolzmünster',
    });
    expect(result.structuredContent).toMatchObject({
      results: [
        { document_number: 'GEMREA_OB_41203_20260703_3' },
        { document_number: 'GEMREA_OB_41203_20260703_4' },
      ],
      totalCount: 4,
    });
    expect(result.structuredContent).not.toHaveProperty('truncated');
    expect(contentText(result)).toContain('Excluded 1 on this page from tirol.');
    expect(contentText(result)).toContain('RIS did not identify their Bundesland');
    expect(contentText(result)).toContain('totalCount (4) is the upstream municipality total');
  });

  it.each([
    [1, 1, 0, false],
    [1, 20, 20, true],
    [2, 11, 11, false],
  ])(
    'uses verified totals only for a complete first page (%s of total %s)',
    async (page, total, expected, more) => {
      const hit = parseSearchResponse(fixture('search-gra.json')).hits[0];
      if (hit?.metadata.controller !== 'Gemeinden') throw new Error('Expected a GrA fixture');
      const other = { ...hit, metadata: { ...hit.metadata, state: 'Tirol' } };
      searchGazette.mockResolvedValue({ hits: [other], page, pageSize: 10, total });
      const result = await runToolContract(risSearchGazette, {
        scope: 'municipal',
        state: 'oberoesterreich',
        municipality: 'Innsbruck',
        page,
        page_size: 10,
      });
      expect(result.structuredContent).toMatchObject({ results: [], totalCount: expected, page });
      if (more) expect(result.structuredContent).toHaveProperty('truncated', true);
      else expect(result.structuredContent).not.toHaveProperty('truncated');
    },
  );

  it('preserves a RIS page-past-end error when using the local state filter', async () => {
    searchGazette.mockRejectedValue(validationError('Die Seitennummer ist höher als erlaubt.'));
    const result = await runToolContract(risSearchGazette, {
      scope: 'municipal',
      state: 'oberoesterreich',
      municipality: 'Linz',
      page: 999,
    });
    expect(result.structuredContent).toMatchObject({
      error: {
        data: {
          reason: 'invalid_query',
          recovery: { hint: expect.stringContaining('lower page') },
        },
      },
    });
    expect(contentText(result)).toContain('lower page');
  });
});

describe('risSearchGazette — Vbl non-Tirol short-circuit', () => {
  it('returns a zero-hit success without calling the service for a non-Tirol ordinance-gazette request', async () => {
    const ctx = createMockContext({ errors: risSearchGazette.errors });
    const input = risSearchGazette.input.parse({ scope: 'wien', series: 'ordinance_gazette' });
    const result = await risSearchGazette.handler(input, ctx);
    expect(result.results).toEqual([]);
    expect(searchGazette).not.toHaveBeenCalled();
    const enrichment = getEnrichment(ctx);
    expect(enrichment.totalCount).toBe(0);
    expect(enrichment.servedApplication).toBe('Vbl');
    expect(enrichment.notice).toContain(
      "Verordnungsblätter in RIS currently cover Tirol (2022+) — other states' ordinance gazettes are not yet published here.",
    );
  });

  it('calls the service normally for scope: tirol (the one state Vbl covers)', async () => {
    searchGazette.mockResolvedValue(parseSearchResponse(fixture('search-zero-hits.json')));
    const ctx = createMockContext({ errors: risSearchGazette.errors });
    const input = risSearchGazette.input.parse({ scope: 'tirol', series: 'ordinance_gazette' });
    await risSearchGazette.handler(input, ctx);
    expect(searchGazette).toHaveBeenCalledOnce();
    expect(getEnrichment(ctx).servedApplication).toBe('Vbl');
  });

  it('keeps the coverage notice ahead of a reversed window (#92)', async () => {
    const ctx = createMockContext({ errors: risSearchGazette.errors });
    const input = risSearchGazette.input.parse({
      scope: 'wien',
      series: 'ordinance_gazette',
      published_from: '2026-06-30',
      published_to: '2026-01-01',
    });
    expect(await risSearchGazette.handler(input, ctx)).toEqual({ results: [] });
    expect(searchGazette).not.toHaveBeenCalled();
    expect(getEnrichment(ctx).notice).toBe(
      "0 gazette entries matched. Verordnungsblätter in RIS currently cover Tirol (2022+) — other states' ordinance gazettes are not yet published here.",
    );
  });
});

describe('risSearchGazette — federal era-tier routing (servedApplication)', () => {
  const zeroHitsResult = parseSearchResponse(fixture('search-zero-hits.json'));

  beforeEach(() => {
    searchGazette.mockResolvedValue(zeroHitsResult);
  });

  it('routes a bare current-era number to BgblAuth', async () => {
    const ctx = createMockContext({ errors: risSearchGazette.errors });
    const input = risSearchGazette.input.parse({ number: '171/2026' });
    await risSearchGazette.handler(input, ctx);
    expect(getEnrichment(ctx).servedApplication).toBe('BgblAuth');
  });

  it('routes a pre-2004 number to BgblPdf', async () => {
    const ctx = createMockContext({ errors: risSearchGazette.errors });
    const input = risSearchGazette.input.parse({ number: '50/1998' });
    await risSearchGazette.handler(input, ctx);
    expect(getEnrichment(ctx).servedApplication).toBe('BgblPdf');
  });

  // Both bounds are set: a one-sided published_from is open into every later tier and is
  // rejected as cross-tier, so it can no longer stand in for "an imperial-era range".
  it('routes a pre-1941 date range to BgblAlt', async () => {
    const ctx = createMockContext({ errors: risSearchGazette.errors });
    const input = risSearchGazette.input.parse({
      published_from: '1900-01-01',
      published_to: '1930-12-31',
    });
    await risSearchGazette.handler(input, ctx);
    expect(getEnrichment(ctx).servedApplication).toBe('BgblAlt');
  });

  it('routes a date range inside the post-war window to BgblPdf', async () => {
    const ctx = createMockContext({ errors: risSearchGazette.errors });
    const input = risSearchGazette.input.parse({
      published_from: '1961-01-01',
      published_to: '1961-12-31',
    });
    await risSearchGazette.handler(input, ctx);
    expect(getEnrichment(ctx).servedApplication).toBe('BgblPdf');
  });

  it('routes a query with no date bound at all to the current tier', async () => {
    const ctx = createMockContext({ errors: risSearchGazette.errors });
    const input = risSearchGazette.input.parse({ query: 'Datenschutz' });
    await risSearchGazette.handler(input, ctx);
    expect(getEnrichment(ctx).servedApplication).toBe('BgblAuth');
  });

  it('forces the postwar tier for part: pre_1997 regardless of number', async () => {
    const ctx = createMockContext({ errors: risSearchGazette.errors });
    const input = risSearchGazette.input.parse({ part: 'pre_1997' });
    await risSearchGazette.handler(input, ctx);
    expect(getEnrichment(ctx).servedApplication).toBe('BgblPdf');
  });
});

// state_era selects a series, it does not add one: each value resolves to exactly one
// application, and the authentic LgblAuth stays the default. The two series cover disjoint
// eras, so a caller who wants both makes two calls.
describe('risSearchGazette — state_era series routing (servedApplication)', () => {
  const zeroHitsResult = parseSearchResponse(fixture('search-zero-hits.json'));

  beforeEach(() => {
    searchGazette.mockResolvedValue(zeroHitsResult);
  });

  it('routes an omitted state_era to the authentic LgblAuth', async () => {
    const ctx = createMockContext({ errors: risSearchGazette.errors });
    const input = risSearchGazette.input.parse({ scope: 'salzburg' });
    await risSearchGazette.handler(input, ctx);
    expect(getEnrichment(ctx).servedApplication).toBe('LgblAuth');
  });

  it('routes state_era: current to the authentic LgblAuth', async () => {
    const ctx = createMockContext({ errors: risSearchGazette.errors });
    const input = risSearchGazette.input.parse({ scope: 'salzburg', state_era: 'current' });
    await risSearchGazette.handler(input, ctx);
    expect(getEnrichment(ctx).servedApplication).toBe('LgblAuth');
  });

  it('routes state_era: legacy to Lgbl for a state the historical series carries', async () => {
    const ctx = createMockContext({ errors: risSearchGazette.errors });
    const input = risSearchGazette.input.parse({ scope: 'salzburg', state_era: 'legacy' });
    await risSearchGazette.handler(input, ctx);
    expect(getEnrichment(ctx).servedApplication).toBe('Lgbl');
  });

  it('routes state_era: legacy to LgblNO for Niederösterreich', async () => {
    const ctx = createMockContext({ errors: risSearchGazette.errors });
    const input = risSearchGazette.input.parse({ scope: 'niederoesterreich', state_era: 'legacy' });
    await risSearchGazette.handler(input, ctx);
    expect(getEnrichment(ctx).servedApplication).toBe('LgblNO');
  });

  // Only legacy conflicts with the ordinance gazette — current must still resolve to Vbl.
  it('routes series: ordinance_gazette with state_era: current to Vbl', async () => {
    const ctx = createMockContext({ errors: risSearchGazette.errors });
    const input = risSearchGazette.input.parse({
      scope: 'tirol',
      series: 'ordinance_gazette',
      state_era: 'current',
    });
    await risSearchGazette.handler(input, ctx);
    expect(getEnrichment(ctx).servedApplication).toBe('Vbl');
  });
});

// One call serves one application, so a federal publication-date interval must lie inside a
// single era tier. Before this, the interval was collapsed to the start year and the query was
// served entirely by whichever tier that named — a successful-looking result missing every
// record from the other side of the boundary (#11).
describe('risSearchGazette — cross-tier federal date ranges', () => {
  const zeroHitsResult = parseSearchResponse(fixture('search-zero-hits.json'));

  it('rejects the 2003/2004 boundary span, naming both tiers and the split date', async () => {
    const err = await contractError(risSearchGazette, {
      scope: 'federal',
      published_from: '2003-12-01',
      published_to: '2004-01-31',
      page_size: 10,
    });
    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.data).toMatchObject({ reason: 'cross_tier_range' });
    expect(err.message).toContain('published_from 2003-12-01 / published_to 2004-01-31');
    expect(err.message).toContain('spans 2 federal era tiers');
    expect(err.message).toContain('BgblAuth (2004 and later)');
    expect(err.message).toContain('BgblPdf (1945–2003)');
    expect(err.message).toContain('Split it at 2004-01-01');
    expect(err.data?.recovery).toMatchObject({
      hint: expect.stringContaining('2004-01-01 (BgblAuth begins)'),
    });
    expect(searchGazette).not.toHaveBeenCalled();
  });

  it('serves the December-only control from BgblPdf, with December dates only', async () => {
    searchGazette.mockResolvedValue(parseSearchResponse(fixture('search-bgblpdf-2003-12.json')));
    const ctx = createMockContext({ errors: risSearchGazette.errors });
    const input = risSearchGazette.input.parse({
      scope: 'federal',
      published_from: '2003-12-01',
      published_to: '2003-12-31',
      page_size: 10,
    });
    const result = await risSearchGazette.handler(input, ctx);
    expect(getEnrichment(ctx).servedApplication).toBe('BgblPdf');
    expect(getEnrichment(ctx).totalCount).toBe(140);
    expect(result.results).toHaveLength(2);
    for (const record of result.results) {
      expect(record.published).toMatch(/^2003-12-/u);
      expect(record.binding).toBe('historical_record');
    }
  });

  it('serves the January-only control from BgblAuth, with January dates only', async () => {
    searchGazette.mockResolvedValue(parseSearchResponse(fixture('search-bgblauth-2004-01.json')));
    const ctx = createMockContext({ errors: risSearchGazette.errors });
    const input = risSearchGazette.input.parse({
      scope: 'federal',
      published_from: '2004-01-01',
      published_to: '2004-01-31',
      page_size: 10,
    });
    const result = await risSearchGazette.handler(input, ctx);
    expect(getEnrichment(ctx).servedApplication).toBe('BgblAuth');
    expect(getEnrichment(ctx).totalCount).toBe(72);
    expect(result.results).toHaveLength(2);
    for (const record of result.results) {
      expect(record.published).toMatch(/^2004-01-/u);
      expect(record.binding).toBe('authentic');
    }
  });

  it('rejects a three-tier span, naming every tier and both boundaries in order', async () => {
    const ctx = createMockContext({ errors: risSearchGazette.errors });
    const input = risSearchGazette.input.parse({
      published_from: '1900-01-01',
      published_to: '2010-12-31',
    });
    const err = await captureError(risSearchGazette.handler(input, ctx));
    expect(err.data).toMatchObject({ reason: 'cross_tier_range' });
    expect(err.message).toContain('spans 3 federal era tiers');
    expect(err.message).toContain('BgblAlt (1848–1940)');
    expect(err.message).toContain('Split it at 1945-01-01 and 2004-01-01');
    expect(searchGazette).not.toHaveBeenCalled();
  });

  it('rejects a one-sided published_from that is open into a later tier', async () => {
    const ctx = createMockContext({ errors: risSearchGazette.errors });
    const input = risSearchGazette.input.parse({ published_from: '2003-12-01' });
    const err = await captureError(risSearchGazette.handler(input, ctx));
    expect(err.data).toMatchObject({ reason: 'cross_tier_range' });
    expect(err.message).toContain(
      'published_from 2003-12-01 with no published_to (open-ended) spans 2 federal era tiers',
    );
    expect(searchGazette).not.toHaveBeenCalled();
  });

  it('rejects a one-sided published_to that is open into an earlier tier', async () => {
    const ctx = createMockContext({ errors: risSearchGazette.errors });
    const input = risSearchGazette.input.parse({ published_to: '2003-12-31' });
    const err = await captureError(risSearchGazette.handler(input, ctx));
    expect(err.data).toMatchObject({ reason: 'cross_tier_range' });
    expect(err.message).toContain(
      'published_to 2003-12-31 with no published_from (open-ended) spans 2 federal era tiers',
    );
    expect(searchGazette).not.toHaveBeenCalled();
  });

  // No application covers 1941–1944: BgblAlt ends in 1940, BgblPdf resumes in 1945. The
  // interval owns no tier, so it is a legitimate zero-hit answer with a notice, not a
  // cross-tier rejection.
  it('serves a range falling entirely in the 1941–1944 gap as zero hits with a notice', async () => {
    searchGazette.mockResolvedValue(zeroHitsResult);
    const ctx = createMockContext({ errors: risSearchGazette.errors });
    const input = risSearchGazette.input.parse({
      published_from: '1941-01-01',
      published_to: '1944-12-31',
    });
    const result = await risSearchGazette.handler(input, ctx);
    expect(result.results).toEqual([]);
    expect(searchGazette).toHaveBeenCalledOnce();
    const enrichment = getEnrichment(ctx);
    expect(enrichment.totalCount).toBe(0);
    expect(enrichment.servedApplication).toBe('BgblAlt');
    expect(enrichment.notice).toContain(
      'RIS carries no federal gazette for 1941–1944 — BgblAlt ends in 1940 (GBlÖ) and BgblPdf resumes in 1945 (StGBl).',
    );
  });

  it('rejects a range that straddles the gap and both tiers around it', async () => {
    const ctx = createMockContext({ errors: risSearchGazette.errors });
    const input = risSearchGazette.input.parse({
      published_from: '1939-01-01',
      published_to: '1946-12-31',
    });
    const err = await captureError(risSearchGazette.handler(input, ctx));
    expect(err.data).toMatchObject({ reason: 'cross_tier_range' });
    expect(err.message).toContain('spans 2 federal era tiers');
    expect(err.message).toContain('Split it at 1945-01-01');
    expect(searchGazette).not.toHaveBeenCalled();
  });

  it('serves a range that starts in the gap and ends in one tier, noting the gap', async () => {
    searchGazette.mockResolvedValue(zeroHitsResult);
    const ctx = createMockContext({ errors: risSearchGazette.errors });
    const input = risSearchGazette.input.parse({
      published_from: '1941-01-01',
      published_to: '1946-12-31',
    });
    await risSearchGazette.handler(input, ctx);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.servedApplication).toBe('BgblPdf');
    expect(enrichment.notice).toContain('RIS carries no federal gazette for 1941–1944');
  });

  // part: pre_1997 and a year-bearing number name the tier outright — the date range is a
  // secondary filter there, so neither is refused for spanning.
  it('keeps part: pre_1997 pinned to BgblPdf despite a spanning range', async () => {
    searchGazette.mockResolvedValue(zeroHitsResult);
    const ctx = createMockContext({ errors: risSearchGazette.errors });
    const input = risSearchGazette.input.parse({
      part: 'pre_1997',
      published_from: '2003-12-01',
      published_to: '2004-01-31',
    });
    await risSearchGazette.handler(input, ctx);
    expect(getEnrichment(ctx).servedApplication).toBe('BgblPdf');
    expect(searchGazette).toHaveBeenCalledOnce();
  });

  it("keeps a number's trailing year in charge of the tier despite a spanning range", async () => {
    searchGazette.mockResolvedValue(zeroHitsResult);
    const ctx = createMockContext({ errors: risSearchGazette.errors });
    const input = risSearchGazette.input.parse({
      number: '146/2003',
      published_from: '2003-12-01',
      published_to: '2004-01-31',
    });
    await risSearchGazette.handler(input, ctx);
    expect(getEnrichment(ctx).servedApplication).toBe('BgblPdf');
    expect(searchGazette).toHaveBeenCalledOnce();
  });

  it('leaves non-federal scopes untouched by the tier check', async () => {
    searchGazette.mockResolvedValue(zeroHitsResult);
    const ctx = createMockContext({ errors: risSearchGazette.errors });
    const input = risSearchGazette.input.parse({
      scope: 'salzburg',
      published_from: '1900-01-01',
      published_to: '2026-12-31',
    });
    await risSearchGazette.handler(input, ctx);
    expect(getEnrichment(ctx).servedApplication).toBe('LgblAuth');
    expect(searchGazette).toHaveBeenCalledOnce();
  });

  it('answers a reversed interval whose bounds sit in different tiers as reversed, not cross-tier (#92)', async () => {
    const result = await runToolContract(risSearchGazette, {
      scope: 'federal',
      published_from: '2010-01-01',
      published_to: '1990-01-01',
    });
    const notice =
      'published_from 2010-01-01 is after published_to 1990-01-01 — a reversed window holds no dates, so nothing matches and RIS was not queried. Retry with the bounds swapped: published_from 1990-01-01, published_to 2010-01-01.';

    expect(result.isError).not.toBe(true);
    expect(searchGazette).not.toHaveBeenCalled();
    expect(result.structuredContent).toMatchObject({
      notice,
      page: 1,
      pageSize: 20,
      results: [],
      servedApplication: 'BgblAuth',
      totalCount: 0,
    });
    const text = contentText(result);
    expect(text.split('\n')).toContain(`> ${notice}`);
    expect(text).not.toContain('Range served by');
    expect(text).not.toContain('era tier');
  });
});

describe('risSearchGazette — zero-hit notices', () => {
  const zeroHitsResult = parseSearchResponse(fixture('search-zero-hits.json'));

  beforeEach(() => {
    searchGazette.mockResolvedValue(zeroHitsResult);
  });

  it('contains only the base fragment for a plain current-era query', async () => {
    const ctx = createMockContext({ errors: risSearchGazette.errors });
    const input = risSearchGazette.input.parse({ query: 'Datenschutz' });
    await risSearchGazette.handler(input, ctx);
    expect(getEnrichment(ctx).notice).toBe('0 gazette entries matched.');
  });

  it('includes the number/citation guidance when number is set', async () => {
    const ctx = createMockContext({ errors: risSearchGazette.errors });
    const input = risSearchGazette.input.parse({ number: '171/2026' });
    await risSearchGazette.handler(input, ctx);
    const notice = getEnrichment(ctx).notice as string;
    expect(notice).toContain('Verify part and year');
    expect(notice).toContain('ris_lookup_citation resolves it directly');
  });

  it('flags a number/part Roman-numeral mismatch', async () => {
    const ctx = createMockContext({ errors: risSearchGazette.errors });
    const input = risSearchGazette.input.parse({ number: 'BGBl. II Nr. 171/2026', part: 'part1' });
    await risSearchGazette.handler(input, ctx);
    const notice = getEnrichment(ctx).notice as string;
    expect(notice).toContain('number names part II but the part filter is I — drop one.');
  });

  it('includes federal issuer guidance that names no value the tool itself rejects', async () => {
    // The old fragment advised 'BMK*', which the ministry resolution rejects before any call
    // (an abbreviation-shaped token missing from the table) — a zero-hit notice may only
    // suggest values that can run (#44).
    const ctx = createMockContext({ errors: risSearchGazette.errors });
    const input = risSearchGazette.input.parse({ issuer: 'BMK' });
    await risSearchGazette.handler(input, ctx);
    const notice = getEnrichment(ctx).notice as string;
    expect(notice).toContain('the ministry name at the time of promulgation counts');
    expect(notice).toContain('ris_list_reference topic ministries');
    expect(notice).not.toContain('*');
  });

  it('includes exact-match issuer guidance for an ordinance gazette', async () => {
    // Vbl Einbringer is an exact-match expression: RIS refuses a wildcard in-band.
    const ctx = createMockContext({ errors: risSearchGazette.errors });
    const input = risSearchGazette.input.parse({
      scope: 'tirol',
      series: 'ordinance_gazette',
      issuer: 'Nichtexistent',
    });
    await risSearchGazette.handler(input, ctx);
    const notice = getEnrichment(ctx).notice as string;
    expect(notice).toContain('ordinance-gazette issuer is an exact match');
    expect(notice).not.toContain('*');
  });

  // The two historical tiers get their own fragment. BgblAlt's floor (1848) and its
  // metadata-only status are not BgblPdf's — a shared string told a post-war caller its
  // results carried no content_urls when that tier is exactly the one that has them (#24).
  it('names only BgblAlt’s window and caveats for an imperial-era federal range', async () => {
    const ctx = createMockContext({ errors: risSearchGazette.errors });
    const input = risSearchGazette.input.parse({
      published_from: '1900-01-01',
      published_to: '1930-12-31',
    });
    await risSearchGazette.handler(input, ctx);
    const notice = getEnrichment(ctx).notice as string;
    expect(notice).toContain(
      'Range served by BgblAlt 1848–1940; pre-1848 gazettes are not in RIS. BgblAlt is metadata-only — hits carry no content_urls, and the scans are ÖNB-hosted, linked as alex_url.',
    );
    expect(notice).not.toContain('BgblPdf');
  });

  it('names only BgblPdf’s window and caveats for a post-war federal range', async () => {
    const ctx = createMockContext({ errors: risSearchGazette.errors });
    const input = risSearchGazette.input.parse({
      published_from: '1950-01-01',
      published_to: '1950-12-31',
      title: 'Zzzqxnonexistent',
    });
    await risSearchGazette.handler(input, ctx);
    const notice = getEnrichment(ctx).notice as string;
    expect(notice).toContain(
      'Range served by BgblPdf 1945–2003 (Staats- und Bundesgesetzblatt), which carries full HTML/PDF renditions.',
    );
    expect(notice).toContain('Gazette parts I/II/III exist only from 1997');
    expect(notice).toContain('part: pre_1997');
    // BgblAlt's floor and its metadata-only caveat belong to the imperial branch alone.
    expect(notice).not.toContain('BgblAlt');
    expect(notice).not.toContain('metadata-only');
    expect(notice).not.toContain('1848');
  });

  it('includes the district-coverage guidance for scope: district', async () => {
    const ctx = createMockContext({ errors: risSearchGazette.errors });
    const input = risSearchGazette.input.parse({ scope: 'district' });
    await risSearchGazette.handler(input, ctx);
    const notice = getEnrichment(ctx).notice as string;
    expect(notice).toContain('District promulgations cover NÖ (2021+)');
  });

  it('includes the Tirol-only ordinance-gazette caveat for scope: tirol with series: ordinance_gazette', async () => {
    const ctx = createMockContext({ errors: risSearchGazette.errors });
    const input = risSearchGazette.input.parse({ scope: 'tirol', series: 'ordinance_gazette' });
    await risSearchGazette.handler(input, ctx);
    const notice = getEnrichment(ctx).notice as string;
    expect(notice).toContain(
      "Verordnungsblätter in RIS currently cover Tirol (2022+) — other states' ordinance gazettes are not yet published here.",
    );
  });
});

describe('risSearchGazette — error mapping', () => {
  // The handler's `.catch()` re-maps in-band RIS errors surfaced by the service onto this
  // tool's declared contract: a Client error (ValidationError) becomes invalid_query
  // (ValidationError) and a transport/Server error (ServiceUnavailable) becomes
  // upstream_error — each carrying the original RIS message plus reason + recovery on the wire.
  it('maps a service ValidationError rejection to the invalid_query contract error', async () => {
    const upstreamError = validationError("The 'Bgblnummer' element is invalid.", {
      risApplication: 'BgblAuth',
    });
    searchGazette.mockRejectedValue(upstreamError);
    const ctx = createMockContext({ errors: risSearchGazette.errors });
    const input = risSearchGazette.input.parse({ query: 'Datenschutz' });
    const err = await captureError(risSearchGazette.handler(input, ctx));
    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.data).toMatchObject({ reason: 'invalid_query' });
    expect(err.message).toContain("'Bgblnummer' element is invalid.");
  });

  it('maps a service ServiceUnavailable rejection to the upstream_error contract error', async () => {
    const upstreamError = serviceUnavailable('RIS returned a non-JSON response.', {});
    searchGazette.mockRejectedValue(upstreamError);
    const ctx = createMockContext({ errors: risSearchGazette.errors });
    const input = risSearchGazette.input.parse({ query: 'Datenschutz' });
    const err = await captureError(risSearchGazette.handler(input, ctx));
    expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(err.data).toMatchObject({ reason: 'upstream_error', retryable: true });
  });

  it('maps a fetch deadline to upstream_timeout, keeping -32004 on the wire', async () => {
    searchGazette.mockRejectedValue(timeout('fetch GET https://data.bka.gv.at timed out.', {}));
    const ctx = createMockContext({ errors: risSearchGazette.errors });
    const input = risSearchGazette.input.parse({ query: 'Datenschutz' });
    const err = await captureError(risSearchGazette.handler(input, ctx));
    expect(err.code).toBe(JsonRpcErrorCode.Timeout);
    expect(err.data).toMatchObject({ reason: 'upstream_timeout', retryable: true });
  });

  // Each case below passes the input schema and is then refused by the request builder. The
  // real builder runs on the params the handler produced, so the asserted message is the one
  // a caller actually receives. The builder names the service param and the RIS application
  // code the caller never sent; the handler restates every one of them over the tool's own
  // field names and the scope/series/state_era — or, for a federal era tier, the window plus
  // the input that routed there (#12, #29).
  it.each([
    [
      'sort_by on the current federal tier',
      { scope: 'federal', sort_by: 'number' },
      "sort_by: 'number' is not available for the 2004-and-later federal gazette. Use sort_by: 'published', or drop sort_by.",
      'Set sort_by to one of: published — or omit sort_by.',
    ],
    [
      'type on district gazettes',
      { scope: 'district', type: 'laws' },
      "type is not available for scope 'district'. Drop type — it filters the federal gazette from 1945 on and state law gazettes.",
      'Change or drop type, as the message describes.',
    ],
    [
      'number on the Niederösterreich legacy series',
      { scope: 'niederoesterreich', state_era: 'legacy', number: '61/2026' },
      "number is not available for the Niederösterreich systematic collection (scope 'niederoesterreich', state_era 'legacy'). Use systematic_number for the Gliederungszahl, or set state_era: 'current' to search Niederösterreich's authentic Landesgesetzblatt by number.",
      'Change or drop number, as the message describes.',
    ],
    [
      'part on the imperial tier a pre-1941 number routed to',
      { scope: 'federal', number: '189/1902', part: 'part1' },
      "part is not available for the 1848–1940 federal gazette, which number '189/1902' selected — federal gazette parts I/II/III exist only from 1997. Drop part.",
      'Change or drop part, as the message describes.',
    ],
    [
      'issuer on the post-war tier a pre-2004 number routed to',
      { scope: 'federal', number: '171/1980', issuer: 'BMF' },
      "issuer is not available for the 1945–2003 federal gazette, which number '171/1980' selected — the issuing-body filter covers the 2004-and-later federal gazette and ordinance gazettes. Drop issuer.",
      'Change or drop issuer, as the message describes.',
    ],
    [
      'issuer on the post-war tier a pre-2004 date range routed to',
      { scope: 'federal', published_from: '1980-01-01', published_to: '1980-12-31', issuer: 'BMF' },
      'issuer is not available for the 1945–2003 federal gazette, which published_from 1980-01-01 / published_to 1980-12-31 selected — the issuing-body filter covers the 2004-and-later federal gazette and ordinance gazettes. Drop issuer.',
      'Change or drop issuer, as the message describes.',
    ],
  ])(
    'states a builder rejection of %s in the caller’s vocabulary',
    async (_label, raw, message, hint) => {
      searchGazette.mockImplementation(async (params: GazetteSearchParams) => {
        buildGazetteRequest(params);
        throw new Error('unreachable — the builder was expected to reject these params');
      });
      const err = await contractError(risSearchGazette, raw);
      expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(err.data).toMatchObject({ reason: 'invalid_query' });
      expect(err.message).toBe(message);
      // Nothing the caller could not have written itself survives into the message.
      expect(err.message).not.toMatch(/BgblAuth|BgblPdf|BgblAlt|LgblNO|Bvb|sortBy/u);
      expect(err.message).not.toContain('silently ignored upstream');
      // A local rejection is never a page past the end: its recovery names the field (#59).
      expect(err.data?.recovery).toEqual({ hint });
    },
  );

  it('leads the recovery hint with the page for an out-of-range page (#30)', async () => {
    // RIS answers a page past the end with a German message that names no element, so
    // "correct the parameter named in the message" resolves to nothing and the reference
    // topics are dead ends. The page has to come first in the hint.
    searchGazette.mockRejectedValue(
      validationError('Die Seitennummer ist höher als die Anzahl der verfügbaren Seiten', {}),
    );
    const err = await contractError(risSearchGazette, { query: 'Datenschutz', page: 9999 });
    expect(err.data).toMatchObject({ reason: 'invalid_query' });
    expect(err.message).toContain('Seitennummer');
    expect(err.data?.recovery).toMatchObject({
      hint: expect.stringMatching(
        /^For a page past the end, request a lower page, starting from 1\./u,
      ),
    });
  });

  it('maps a builder rejection of a state absent from the legacy series to invalid_query', async () => {
    searchGazette.mockImplementation(async (params: GazetteSearchParams) => {
      buildGazetteRequest(params);
      throw new Error('unreachable — the builder was expected to reject these params');
    });
    const result = await runToolContract(risSearchGazette, { scope: 'wien', state_era: 'legacy' });
    const err = (result.structuredContent as { error: WireError }).error;
    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.data).toMatchObject({ reason: 'invalid_query' });
    expect(err.message).toContain('The historical Lgbl gazette has no Wien');
    // The builder rejects its `state`; the caller cures it through state_era (#59).
    const hint = 'Change or drop state_era, as the message describes.';
    expect(err.data?.recovery).toEqual({ hint });
    expect(contentText(result)).toContain(hint);
    expect(contentText(result)).not.toMatch(/page/iu);
  });
});

describe('risSearchGazette — a sort_direction without sort_by (#140)', () => {
  const CASES: [args: Record<string, unknown>, expected: string][] = [
    [
      { scope: 'federal' },
      "because it applies only with sort_by — RIS's default order applies. To sort this search, set sort_by to published.",
    ],
    [
      { scope: 'federal', published_to: '1940-12-31' },
      "because it applies only with sort_by — RIS's default order applies. To sort this search, set sort_by to number or published.",
    ],
    [
      { scope: 'tirol', state_era: 'legacy' },
      "because it applies only with sort_by — RIS's default order applies. To sort this search, set sort_by to number or published.",
    ],
    [
      { scope: 'niederoesterreich', state_era: 'legacy' },
      "because it applies only with sort_by — RIS's default order applies. To sort this search, set sort_by to published.",
    ],
    [
      { scope: 'district' },
      "because it applies only with sort_by — RIS's default order applies. To sort this search, set sort_by to published.",
    ],
  ];

  const call = async (args: Record<string, unknown>, payload = 'search-bvb.json') => {
    searchGazette.mockReset();
    searchGazette.mockResolvedValue(parseSearchResponse(fixture(payload)));
    const result = await runToolContract(risSearchGazette, args);
    return { notice: successNotice(result), params: searchGazette.mock.calls[0]?.[0] };
  };

  it.each(CASES)('discloses the ignored direction: %j', async (args, expected) => {
    const lone = await call({ ...args, sort_direction: 'ascending' });
    expect(lone.notice).toContain(`Ignored sort_direction (ascending) ${expected}`);
    // The first page is the one RIS serves without a direction: the builder sends none on its own.
    expect(buildGazetteRequest(lone.params)).toEqual(
      buildGazetteRequest((await call(args)).params),
    );
  });

  it('joins the disclosure with the zero-hit guidance', async () => {
    const [args] = CASES[0]!;
    const { notice } = await call(
      { ...args, sort_direction: 'ascending' },
      'search-zero-hits.json',
    );
    expect(notice).toMatch(/Ignored sort_direction .* applies.*\b0 /u);
  });

  it.each([
    [{}],
    [{ sort_by: 'published' }],
    [{ sort_by: 'published', sort_direction: 'ascending' }],
  ])('adds nothing for %j', async (sort) => {
    expect((await call({ scope: 'federal', ...sort })).notice).not.toContain('sort_direction');
  });
});

describe('risSearchGazette — text filters: "" omitted, whitespace-only rejected (#39, #138)', () => {
  /** Every optional free-text input: [field, the scope it applies to, a value, builder key]. */
  const TEXT_FILTERS = [
    ['query', {}, ' Klimaschutz ', 'query'],
    ['title', {}, 'Klimaschutzgesetz', 'title'],
    ['number', {}, '171/2026', 'number'],
    [
      'systematic_number',
      { scope: 'niederoesterreich', state_era: 'legacy' },
      '0001/1-62',
      'systematicNumber',
    ],
    ['issuer', {}, 'BMF', 'issuer'],
    [
      'district_authority',
      { scope: 'district' },
      'Bezirkshauptmannschaft Liezen',
      'districtAuthority',
    ],
    ['municipality', { scope: 'municipal' }, 'Graz', 'municipality'],
  ] as const;

  beforeEach(() => {
    searchGazette.mockResolvedValue(parseSearchResponse(fixture('search-zero-hits.json')));
  });

  it.each(TEXT_FILTERS)(
    '%s: a non-blank value reaches RIS unchanged',
    async (field, base, value, key) => {
      const result = await runToolContract(risSearchGazette, { ...base, [field]: value } as never);
      expect(result.isError).not.toBe(true);
      expect(searchGazette).toHaveBeenCalledTimes(1);
      expect(searchGazette.mock.calls[0]![0]).toMatchObject({ [key]: value });
    },
  );

  it.each(TEXT_FILTERS)(
    '%s: "" reads as omitted over runToolContract while direct .safeParse("") still rejects',
    async (field, base, _value, key) => {
      expect(risSearchGazette.input.safeParse({ ...base, [field]: '' }).success).toBe(false);
      const omitted = await runToolContract(risSearchGazette, { ...base } as never);
      const omittedParams = searchGazette.mock.calls[0]![0];
      searchGazette.mockClear();
      const result = await runToolContract(risSearchGazette, { ...base, [field]: '' } as never);
      expect(result.isError).not.toBe(true);
      expect(searchGazette).toHaveBeenCalledTimes(1);
      expect(searchGazette.mock.calls[0]![0]).toEqual(omittedParams);
      expect(searchGazette.mock.calls[0]![0]).not.toHaveProperty(key);
      expect(result.structuredContent).toEqual(omitted.structuredContent);
      expect(contentText(result)).toBe(contentText(omitted));
    },
  );

  it.each(
    TEXT_FILTERS.flatMap((row) => ['   ', '\t\n'].map((blank) => [row[0], blank, row[1]] as const)),
  )('%s: %j is rejected over the wire before any RIS call', async (field, blank, base) => {
    const result = await runToolContract(risSearchGazette, { ...base, [field]: blank } as never);
    expectArgumentRejection(result, [`${field}: `, 'omit the field to leave it unfiltered']);
    expect(searchGazette).not.toHaveBeenCalled();
  });

  it('reads a blank scope-conditional filter (district_authority: "") as omitted under federal, while rejecting whitespace-only', async () => {
    const omitted = await runToolContract(risSearchGazette, {});
    const omittedParams = searchGazette.mock.calls[0]![0];
    searchGazette.mockClear();
    const blank = await runToolContract(risSearchGazette, { district_authority: '' });
    expect(blank.isError).not.toBe(true);
    expect(searchGazette).toHaveBeenCalledTimes(1);
    expect(searchGazette.mock.calls[0]![0]).toEqual(omittedParams);
    expect(blank.structuredContent).toEqual(omitted.structuredContent);

    searchGazette.mockClear();
    const ws = await runToolContract(risSearchGazette, { district_authority: '   ' });
    expectArgumentRejection(ws, ['district_authority: ', 'omit the field to leave it unfiltered']);
    expect(searchGazette).not.toHaveBeenCalled();
  });

  it('combines "" with folded scope and an active title filter', async () => {
    const result = await runToolContract(risSearchGazette, {
      query: '',
      scope: 'Tirol' as never,
      state: '',
      title: 'Landesgesetz',
    } as never);
    expect(result.isError).not.toBe(true);
    expect(searchGazette).toHaveBeenCalledTimes(1);
    expect(searchGazette.mock.calls[0]![0]).toMatchObject({
      application: 'LgblAuth',
      state: 'tirol',
      title: 'Landesgesetz',
    });
    expect(searchGazette.mock.calls[0]![0]).not.toHaveProperty('query');
  });

  it('sends none of the text filters when every one is omitted', async () => {
    const result = await runToolContract(risSearchGazette, {});
    expect(result.isError).not.toBe(true);
    const params = searchGazette.mock.calls[0]![0] as Record<string, unknown>;
    for (const [, , , key] of TEXT_FILTERS) expect(params).not.toHaveProperty(key);
    expect(params).toMatchObject({ application: 'BgblAuth' });
  });
});

describe('risSearchGazette — a filter RIS drops fails, one it honors answers (#137)', () => {
  const PAGE = parseSearchResponse(fixture('search-bgblauth-2004-01.json'));
  /** A window inside 1848–1940, the metadata-only tier that searches query as the title. */
  const IMPERIAL = { published_from: '1914-08-01', published_to: '1918-11-30' };
  const IMPERIAL_SENT = { 'Kundgemacht.Bis': '1918-11-30', 'Kundgemacht.Von': '1914-08-01' };

  /** Answer each search with `page` at the total `totalOf` gives the RIS parameters it builds. */
  const answer = (totalOf: TotalOf, page: RisSearchResult = PAGE) =>
    answerByTotal<GazetteSearchParams>(searchGazette, buildGazetteRequest, page, totalOf);

  it.each([
    ['number', { number: '*' }, 'BgblAuth', { Bgblnummer: '*' }],
    ['issuer', { issuer: '!!! !!!' }, 'BgblAuth', { EinbringendeStelle: '!!! !!!' }],
    ['title', { scope: 'tirol', title: '!!!' }, 'LgblAuth', { Titel: '!!!' }],
    [
      'issuer',
      { issuer: '-', scope: 'tirol', series: 'ordinance_gazette' },
      'Vbl',
      { Einbringer: '-' },
    ],
    [
      'district_authority',
      { district_authority: '!!!', scope: 'district' },
      'Bvb',
      { Bezirksverwaltungsbehoerde: '!!!' },
    ],
    [
      'systematic_number',
      { scope: 'niederoesterreich', state_era: 'legacy', systematic_number: '!!!' },
      'LgblNO',
      { Gliederungszahl: '!!!' },
    ],
  ] as const)('checks %s %j alone and names it', async (field, input, application, sent) => {
    const requests = answer(() => 500);
    const err = await contractError(risSearchGazette, input);
    expect(requests.slice(1)).toEqual([
      { Applikation: application, ...PAGE_ONE },
      { Applikation: application, ...PAGE_ONE, ...sent },
    ]);
    expect(err.data).toMatchObject({ reason: 'invalid_query' });
    expect(err.message).toMatch(new RegExp(`^${field} ".+" excludes nothing: `, 'u'));
    expectSharedBudget(searchGazette);
  });

  it('checks on RIS’s own total where Oberösterreich is filtered locally', async () => {
    const gra = parseSearchResponse(fixture('search-gra.json'));
    answer(() => 13_442, { ...gra, hits: gra.hits.slice(0, 1) });
    const err = await contractError(risSearchGazette, {
      municipality: '!!!',
      scope: 'municipal',
      state: 'oberoesterreich',
    });
    expect(err.message).toBe(
      'municipality "!!!" excludes nothing: RIS returns 13442 documents of GrA with it and 13442 without it. Omit municipality to search unfiltered.',
    );
  });

  it('names query when the 1848–1940 gazette searched it as the title and dropped it', async () => {
    const requests = answer(() => 1_914);
    const err = await contractError(risSearchGazette, { ...IMPERIAL, query: '!!!' });
    expect(requests).toEqual([
      { Applikation: 'BgblAlt', ...IMPERIAL_SENT, Titel: '!!!' },
      { Applikation: 'BgblAlt', ...IMPERIAL_SENT, ...PAGE_ONE, Titel: '(!!!) NICHT (!!!)' },
    ]);
    expect(err.message).toMatch(/^RIS dropped query "!!!": /u);
    expect(err.message).not.toContain('title');
  });

  it('answers query "§" on the 1848–1940 gazette, keeping the routing notice', async () => {
    const requests = answer((sent) => (sent['Titel'] === '§' ? 12 : 0));
    const result = await runToolContract(risSearchGazette, { ...IMPERIAL, query: '§' });
    expect(requests).toHaveLength(2);
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ totalCount: 12 });
    const { notice } = result.structuredContent as { notice: string };
    expect(notice).toContain('query searched titles');
    expect(notice).not.toContain('may have dropped');
  });

  it('names title there when the caller sent the title, and leaves the unsent query alone', async () => {
    const requests = answer(() => 28_547);
    const err = await contractError(risSearchGazette, { ...IMPERIAL, query: '%', title: '!!!' });
    expect(requests).toHaveLength(3);
    expect(err.message).toMatch(/^title "!!!" excludes nothing: /u);
    expect(err.message).not.toContain('query');
  });

  it('answers with the notice last when the check fails', async () => {
    searchGazette
      .mockResolvedValueOnce(PAGE)
      .mockRejectedValue(timeout('fetch GET https://data.bka.gv.at timed out.', {}));
    const result = await runToolContract(risSearchGazette, { page_size: 5, query: '!!!' });
    expectUnansweredCheck(result, 'query', PAGE.hits.length);
  });
});

describe('risSearchGazette — record mapping, binding labels, and format() parity', () => {
  it('returns normalized local gazette origins on both wire surfaces', async () => {
    searchGazette.mockResolvedValueOnce(parseSearchResponse(fixture('search-gra.json')));
    searchGazette.mockResolvedValueOnce(parseSearchResponse(fixture('search-bvb.json')));

    const municipal = await runToolContract(risSearchGazette, { scope: 'municipal' });
    expect(municipal.structuredContent).toMatchObject({
      results: expect.arrayContaining([
        expect.objectContaining({
          municipality: 'Aurolzmünster',
          state: 'Oberösterreich',
          district: 'Ried',
        }),
      ]),
    });
    expect(contentText(municipal)).toContain('**Municipality:** Aurolzmünster');
    expect(contentText(municipal)).toContain('**State:** Oberösterreich');
    expect(contentText(municipal)).toContain('**District:** Ried');

    const district = await runToolContract(risSearchGazette, { scope: 'district' });
    expect(district.structuredContent).toMatchObject({
      results: expect.arrayContaining([
        expect.objectContaining({ state: 'Burgenland', promulgation: 'VBl. JE Nr.' }),
      ]),
    });
    expect(contentText(district)).toContain('**State:** Burgenland');
    expect(contentText(district)).toContain('**Promulgation:** VBl. JE Nr.');
  });

  it('maps a Bvb (district) hit — authentic binding, PDF surfaced only via authentic_pdf_url', async () => {
    searchGazette.mockResolvedValue(parseSearchResponse(fixture('search-bvb.json')));
    const ctx = createMockContext({ errors: risSearchGazette.errors });
    const input = risSearchGazette.input.parse({ scope: 'district' });
    const result = await risSearchGazette.handler(input, ctx);
    const record = result.results[0]!;
    expect(record.binding).toBe('authentic');
    expect(record.district_authority).toBe('Bezirkshauptmannschaft Jennersdorf');
    expect(record.gazette_number).toBe('9/2026');
    expect(record.issuer).toBe('Bezirkshauptmannschaft Jennersdorf');
    // Bvb publishes the authentic PDF only (Authentisch DataType) — no core rendition URLs.
    expect(record.content_urls).toEqual({});
    expect(record.authentic_pdf_url).toBe(
      'https://www.ris.bka.gv.at/Dokumente/Bvb/BVB_BU_JE_20260703_9/BVB_BU_JE_20260703_9.pdf',
    );
    const text = (risSearchGazette.format!(result)[0] as { type: 'text'; text: string }).text;
    expect(text).toContain(record.document_number);
    expect(text).toContain('**District authority:** Bezirkshauptmannschaft Jennersdorf');
    expect(text).toContain('**Binding:** authentic');
    expect(text).toContain(record.authentic_pdf_url);
  });

  it('maps a GrA municipality from a confirmed Organ when the raw payload omits Gemeinde', async () => {
    searchGazette.mockResolvedValue(parseSearchResponse(fixture('search-gra.json')));
    const ctx = createMockContext({ errors: risSearchGazette.errors });
    const input = risSearchGazette.input.parse({ scope: 'municipal' });
    const result = await risSearchGazette.handler(input, ctx);
    const record = result.results[0]!;
    expect(record.binding).toBe('authentic');
    expect(record.gazette_number).toBe('VBl. Nr. 3/2026');
    expect(record.issuer).toBe('Aurolzmünster');
    expect(record.short_title).toBe('Hebesatzverordnung 2026');
    expect(record.municipality).toBe('Aurolzmünster');
    const text = (risSearchGazette.format!(result)[0] as { type: 'text'; text: string }).text;
    expect(text).toContain('**Issuer:** Aurolzmünster');
    expect(text).toContain('**Municipality:** Aurolzmünster');
  });

  it('keeps association and unknown Organ names as issuer and honors an explicit Gemeinde', async () => {
    const page = parseSearchResponse(fixture('search-gra.json'));
    const hit = page.hits[0];
    if (hit?.metadata.controller !== 'Gemeinden') throw new Error('Expected a GrA fixture');
    const association = 'Gemeindeverband Neue Mittelschule Sillian';
    const unknown = 'Engelhartszell an der Donau';
    const distinctSubmitter =
      'Gemeindeverband für die Kranken- und Unfallfürsorge der Tiroler Gemeindebeamten';
    searchGazette.mockResolvedValue({
      ...page,
      hits: [
        { ...hit, organ: association, submitter: undefined },
        { ...hit, organ: unknown, submitter: undefined },
        {
          ...hit,
          submitter: distinctSubmitter,
          metadata: { ...hit.metadata, municipality: 'St. Florian', district: 'Linz\nLand' },
        },
      ],
    });
    const result = await runToolContract(risSearchGazette, { scope: 'municipal' });
    const records = (result.structuredContent as { results: unknown[] }).results;
    expect(records[0]).toMatchObject({ issuer: association });
    expect(records[1]).toMatchObject({ issuer: unknown });
    expect(records[0]).not.toHaveProperty('municipality');
    expect(records[1]).not.toHaveProperty('municipality');
    expect(records[2]).toMatchObject({
      municipality: 'St. Florian',
      issuer: distinctSubmitter,
      district: 'Linz\nLand',
    });
    const text = contentText(result);
    expect(text.match(/\*\*Municipality:\*\*/gu)).toHaveLength(1);
    expect(readCommonMark(text)).toContain('Linz\nLand');
  });

  it('renders every populated field for a multi-hit LgblAuth result (format() parity)', async () => {
    searchGazette.mockResolvedValue(parseSearchResponse(fixture('search-lgblauth.json')));
    const ctx = createMockContext({ errors: risSearchGazette.errors });
    const input = risSearchGazette.input.parse({ scope: 'salzburg' });
    const result = await risSearchGazette.handler(input, ctx);
    expect(result.results).toHaveLength(2);
    const text = (risSearchGazette.format!(result)[0] as { type: 'text'; text: string }).text;
    for (const record of result.results) {
      expect(record.binding).toBe('authentic');
      expect(text).toContain(record.document_number);
      if (record.gazette_number !== undefined) expect(text).toContain(record.gazette_number);
      if (record.type !== undefined) expect(text).toContain(record.type);
      if (record.published !== undefined) expect(text).toContain(record.published);
      if (record.issuer !== undefined) expect(text).toContain(record.issuer);
      if (record.short_title !== undefined) expect(text).toContain(record.short_title);
      if (record.eli !== undefined) expect(text).toContain(record.eli);
      if (record.authentic_pdf_url !== undefined) expect(text).toContain(record.authentic_pdf_url);
      if (record.alex_url !== undefined) expect(text).toContain(record.alex_url);
      if (record.document_url !== undefined) expect(text).toContain(record.document_url);
      for (const key of ['html', 'pdf', 'rtf', 'xml'] as const) {
        const url = record.content_urls[key];
        if (url !== undefined) expect(text).toContain(url);
      }
    }
    expect(getEnrichment(ctx).servedApplication).toBe('LgblAuth');
  });

  it('maps BgblAlt hits — historical_record, ÖNB scan surfaced via alex_url (the metadata-only tier’s only doc path)', async () => {
    searchGazette.mockResolvedValue(parseSearchResponse(fixture('search-bgblalt.json')));
    const ctx = createMockContext({ errors: risSearchGazette.errors });
    const input = risSearchGazette.input.parse({
      published_from: '1940-01-01',
      published_to: '1940-12-31',
    });
    const result = await risSearchGazette.handler(input, ctx);
    expect(result.results).toHaveLength(2);
    const first = result.results[0]!;
    expect(first.binding).toBe('historical_record');
    expect(first.gazette_number).toBe('49/1940');
    expect(first.type).toBe('Kundmachung');
    expect(first.published).toBe('1940-03-31');
    // BgblAlt carries no Dokumentliste — no rendition URLs, no authentic PDF. Its only path to
    // the document is the ÖNB ALEX scan (alex_url) plus the RIS web view (document_url); without
    // them a BgblAlt hit would be a dead end (design "No dead ends").
    expect(first.content_urls).toEqual({});
    expect(first.authentic_pdf_url).toBeUndefined();
    expect(first.alex_url).toContain('alex.onb.ac.at');
    expect(first.document_url).toContain('ris.bka.gv.at');
    const text = (risSearchGazette.format!(result)[0] as { type: 'text'; text: string }).text;
    const read = readCommonMark(text);
    expect(read).toContain(`⟨strong⟩ÖNB scan:⟨/strong⟩ ⟨a⟩${first.alex_url}⟨/a⟩`);
    expect(read).toContain(`⟨strong⟩RIS view:⟨/strong⟩ ⟨a⟩${first.document_url}⟨/a⟩`);
    expect(linkDestinations(text).toSorted()).toEqual(
      stringLeaves(result.results)
        .filter((s) => WEB_URL.test(s))
        .toSorted(),
    );
    expect(getEnrichment(ctx).servedApplication).toBe('BgblAlt');
  });

  it('labels an LgblNO (non-authentic Niederösterreich) result as consolidated_informational', async () => {
    searchGazette.mockResolvedValue(parseSearchResponse(fixture('search-lgblauth.json')));
    const ctx = createMockContext({ errors: risSearchGazette.errors });
    const input = risSearchGazette.input.parse({
      scope: 'niederoesterreich',
      state_era: 'legacy',
    });
    const result = await risSearchGazette.handler(input, ctx);
    expect(result.results[0]!.binding).toBe('consolidated_informational');
    expect(getEnrichment(ctx).servedApplication).toBe('LgblNO');
  });

  it('labels a Lgbl (non-authentic, non-NÖ) result as historical_record', async () => {
    searchGazette.mockResolvedValue(parseSearchResponse(fixture('search-lgblauth.json')));
    const ctx = createMockContext({ errors: risSearchGazette.errors });
    const input = risSearchGazette.input.parse({ scope: 'salzburg', state_era: 'legacy' });
    const result = await risSearchGazette.handler(input, ctx);
    expect(result.results[0]!.binding).toBe('historical_record');
    expect(getEnrichment(ctx).servedApplication).toBe('Lgbl');
  });
});

// The fold itself is swept across every state parameter in _shared.test.ts; this pins that the
// folded code is what routes the gazette and reaches the request on the wire path.
describe('risSearchGazette — state names in scope (#58)', () => {
  it.each([
    ['Niederösterreich', 'niederoesterreich'],
    ['CARINTHIA', 'kaernten'],
  ])('searches the Landesgesetzblatt of the state named %j (%s)', async (scope, code) => {
    searchGazette.mockResolvedValue(parseSearchResponse(fixture('search-zero-hits.json')));
    const result = await runToolContract(risSearchGazette, { scope });
    expect(result.isError).not.toBe(true);
    expect(searchGazette.mock.calls[0]?.[0]).toMatchObject({
      application: 'LgblAuth',
      state: code,
    });
    expect(result.structuredContent).toMatchObject({ servedApplication: 'LgblAuth' });
  });
});

/** Run one call over the wire; return the parsed records, keyed by id too, and each id's text block. */
async function callWire(fixtureName: string, input: Record<string, unknown>) {
  searchGazette.mockResolvedValue(parseSearchResponse(fixture(fixtureName)));
  const result = await runToolContract(risSearchGazette, input as never);
  expect(result.isError).not.toBe(true);
  const { results } = risSearchGazette.output.parse(result.structuredContent);
  const text = contentText(result);
  const blockFor = (documentNumber: string) =>
    text.split('\n\n').find((block) => block.includes(`**Document:** ${documentNumber}`)) ?? '';
  const byId = new Map(results.map((record) => [record.document_number, record]));
  return { blockFor, byId, results };
}

describe('risSearchGazette — legacy Niederösterreich classification and force date (#133)', () => {
  const legacy = { scope: 'niederoesterreich', state_era: 'legacy' } as const;

  it('sends the full classification unchanged with no date default and renders the result', async () => {
    const page = parseSearchResponse(fixture('search-lgblno.json'));
    searchGazette.mockResolvedValue({
      ...page,
      hits: page.hits.slice(0, 1),
      pageSize: 20,
      total: 1,
    });
    const result = await runToolContract(risSearchGazette, {
      ...legacy,
      systematic_number: '0001/1-62',
    });
    expect(result.isError).not.toBe(true);
    expect(buildGazetteRequest(searchGazette.mock.calls[0]![0]).params).toEqual({
      Applikation: 'LgblNO',
      Gliederungszahl: '0001/1-62',
    });
    expect(result.structuredContent).toMatchObject({
      results: [{ document_number: 'LRNI_2007006', systematic_number: '0001/1-62' }],
      totalCount: 1,
    });
    expect(contentText(result)).toContain('**Gliederungszahl:** 0001/1-62');
  });

  it.each([
    [{ in_force_as_of: '1900-01-01' }, { FassungVom: '1900-01-01' }, 'omit in_force_as_of'],
    [{ systematic_number: '0001/1-6' }, { Gliederungszahl: '0001/1-6' }, 'four-digit family'],
  ])('reports an empty match for %j on both surfaces', async (filters, params, guidance) => {
    searchGazette.mockResolvedValue(parseSearchResponse(fixture('search-zero-hits.json')));
    const result = await runToolContract(risSearchGazette, { ...legacy, ...filters });
    expect(result.isError).not.toBe(true);
    expect(buildGazetteRequest(searchGazette.mock.calls[0]![0]).params).toEqual({
      Applikation: 'LgblNO',
      ...params,
    });
    expect(result.structuredContent).toMatchObject({
      notice: expect.stringContaining(guidance),
      results: [],
      totalCount: 0,
    });
    expect(contentText(result)).toContain(guidance);
  });

  it.each([
    [{ scope: 'federal' }, { systematic_number: '0001' }, 'systematic_number'],
    [{ scope: 'niederoesterreich' }, { in_force_as_of: '2010-01-01' }, 'in_force_as_of'],
    [
      { scope: 'salzburg', state_era: 'legacy' },
      { systematic_number: '0001' },
      'systematic_number',
    ],
    [
      { ...legacy, series: 'ordinance_gazette' },
      { in_force_as_of: '2010-01-01' },
      'in_force_as_of',
    ],
    [{ scope: 'district' }, { in_force_as_of: '2010-01-01' }, 'in_force_as_of'],
    [{ scope: 'municipal' }, { systematic_number: '0001' }, 'systematic_number'],
  ] as const)(
    'rejects %j with unsupported legacy filters %j locally',
    async (scope, filters, field) => {
      const result = await runToolContract(risSearchGazette, { ...scope, ...filters });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: {
            reason: 'scope_filter_mismatch',
            recovery: { hint: expect.stringContaining('niederoesterreich') },
          },
          message: expect.stringContaining(field),
        },
      });
      expect(contentText(result)).toContain(field);
      expect(searchGazette).not.toHaveBeenCalled();
    },
  );

  it.each(['0001*', '0001?'])('rejects the wildcard %s locally', async (systematicNumber) => {
    const result = await runToolContract(risSearchGazette, {
      ...legacy,
      systematic_number: systematicNumber,
    });
    expectArgumentRejection(result, ['systematic_number', 'four-digit family']);
    expect(searchGazette).not.toHaveBeenCalled();
  });

  it('rejects an impossible force date locally', async () => {
    const result = await runToolContract(risSearchGazette, {
      ...legacy,
      in_force_as_of: '2010-02-29',
    });
    expectArgumentRejection(result, ['in_force_as_of', 'No such calendar date']);
    expect(searchGazette).not.toHaveBeenCalled();
  });

  it('preserves the out-of-range page error and carries both filters into a capped search', async () => {
    searchGazette.mockRejectedValue(
      validationError('Die Seitennummer ist höher als die Anzahl der verfügbaren Seiten', {}),
    );
    const result = await runToolContract(risSearchGazette, {
      ...legacy,
      in_force_as_of: '2010-01-01',
      page: 3,
      page_size: 100,
      systematic_number: '0001',
    });
    expect(buildGazetteRequest(searchGazette.mock.calls[0]![0]).params).toEqual({
      Applikation: 'LgblNO',
      DokumenteProSeite: 'Twenty',
      FassungVom: '2010-01-01',
      Gliederungszahl: '0001',
      Seitennummer: '3',
    });
    expect(result.structuredContent).toMatchObject({
      error: {
        data: {
          reason: 'invalid_query',
          recovery: { hint: expect.stringContaining('lower page') },
        },
      },
    });
    expect(contentText(result)).toContain('lower page');
  });
});

describe('risSearchGazette — CELEX references, Gliederungszahl, issue and start page (#55)', () => {
  it('surfaces the BgblAuth CELEX list, and [] with no CELEX line when an entry has none', async () => {
    const { blockFor, byId } = await callWire('search-bgblauth-celex.json', {
      scope: 'federal',
      number: '8/2026',
      part: 'part1',
    });
    const seven = [
      '32019L0633',
      '32019L1161',
      '32022L2041',
      '32022L2381',
      '32023L0970',
      '32023L1791',
      '32024L1760',
    ];
    expect(byId.get('BGBLA_2026_I_8')!.celex_references).toEqual(seven);
    expect(blockFor('BGBLA_2026_I_8')).toContain(`**CELEX:** ${seven.join(', ')}`);
    expect(byId.get('BGBLA_2026_I_81')!.celex_references).toEqual(['32024L1233']);
    expect(byId.get('BGBLA_2026_I_88')!.celex_references).toEqual([]);
    expect(blockFor('BGBLA_2026_I_88')).not.toContain('**CELEX:**');
  });

  it('splits the comma-joined BgblPdf CELEX string into separate entries', async () => {
    const { blockFor, byId } = await callWire('search-bgblpdf-celex.json', {
      scope: 'federal',
      published_from: '2003-01-01',
      published_to: '2003-12-31',
    });
    const nine = byId.get('2003_570_2')!.celex_references;
    expect(nine).toHaveLength(9);
    expect(nine.filter((entry) => entry.includes(','))).toEqual([]);
    expect(blockFor('2003_570_2')).toContain(`**CELEX:** ${nine.join(', ')}`);
    expect(byId.get('2003_130_1')!.celex_references).toEqual(['31999L0070', '32001L0019']);
  });

  it('gives an LgblNO entry its Gliederungszahl, issue, and CELEX list', async () => {
    const { blockFor, byId } = await callWire('search-lgblno.json', {
      scope: 'niederoesterreich',
      state_era: 'legacy',
    });
    expect(byId.get('LRNI_2007006')).toMatchObject({
      celex_references: [],
      issue: '6',
      systematic_number: '0001/1-62',
    });
    expect(byId.get('LRNI_2007006')!.gazette_number).toBeUndefined();
    expect(blockFor('LRNI_2007006')).toContain('**Gliederungszahl:** 0001/1-62');
    expect(blockFor('LRNI_2007006')).toContain('**Issue:** 6');
    const lrni86 = byId.get('LRNI_2007086')!;
    expect(lrni86.celex_references).toHaveLength(6);
    expect(lrni86.celex_references).toContain('394L0010R(01)');
    expect(blockFor('LRNI_2007086')).toContain(
      '**CELEX:** 383L0189, 388L0182, 394L0010, 394L0010R(01), 398L0034, 398L0048',
    );
  });

  it('gives a BgblAlt entry its issue and start page', async () => {
    const { blockFor, byId } = await callWire('search-bgblalt.json', {
      published_from: '1940-01-01',
      published_to: '1940-12-31',
    });
    expect(byId.get('glo1940_0049_00357')).toMatchObject({
      celex_references: [],
      issue: '25',
      start_page: '357',
    });
    expect(blockFor('glo1940_0049_00357')).toContain('**Issue:** 25');
    expect(blockFor('glo1940_0049_00357')).toContain('**Start page:** 357');
  });

  it.each([
    ['search-bvb.json', { scope: 'district' }],
    ['search-gra.json', { scope: 'municipal' }],
    ['search-vbl.json', { scope: 'tirol', series: 'ordinance_gazette' }],
  ] as const)('%s records gain celex_references: [] and no other key', async (name, input) => {
    const { results } = await callWire(name, input);
    expect(results.length).toBeGreaterThan(0);
    for (const record of results) {
      expect(record.celex_references).toEqual([]);
      expect(record).not.toHaveProperty('systematic_number');
      expect(record).not.toHaveProperty('issue');
      expect(record).not.toHaveProperty('start_page');
    }
  });
});

describe('risSearchGazette — each entry names the gazette that carried it (#65)', () => {
  it('tells apart the 1945 StGBl. and BGBl. entries that share number "1/1945" (BgblPdf Fundstelle)', async () => {
    const { blockFor, byId } = await callWire('search-bgblpdf-1-1945.json', { number: '1/1945' });
    expect(searchGazette.mock.calls[0]?.[0]).toMatchObject({ application: 'BgblPdf' });
    expect(byId.get('1945_1_0')).toMatchObject({
      gazette_number: '1/1945',
      promulgation: 'StGBl. Nr. 1/1945',
    });
    expect(byId.get('1945_0_0')).toMatchObject({
      gazette_number: '1/1945',
      promulgation: 'BGBl. Nr. 1/1945',
    });
    expect(blockFor('1945_1_0')).toContain('**Promulgation:** StGBl. Nr. 1/1945');
    expect(blockFor('1945_0_0')).toContain('**Promulgation:** BGBl. Nr. 1/1945');
  });

  it('names the gazette of a 1848–1940 entry (BgblAlt Kundmachungsorgan)', async () => {
    const { blockFor, byId } = await callWire('search-bgblalt-1-1920.json', { number: '1/1920' });
    expect(byId.get('sgb1920_0001_00001')!.promulgation).toBe(
      'Staatsgesetzblatt für die Republik Österreich',
    );
    expect(byId.get('bgb1920_0001_00001')!.promulgation).toBe(
      'Bundesgesetzblatt für die Republik Österreich',
    );
    expect(blockFor('sgb1920_0001_00001')).toContain(
      '**Promulgation:** Staatsgesetzblatt für die Republik Österreich',
    );
  });

  it('adds no promulgation to an entry whose gazette records none', async () => {
    const { blockFor, byId } = await callWire('search-bgblauth-celex.json', {
      number: '8/2026',
      part: 'part1',
    });
    expect(byId.get('BGBLA_2026_I_8')).not.toHaveProperty('promulgation');
    expect(blockFor('BGBLA_2026_I_8')).not.toContain('**Promulgation:**');
  });
});

describe('risSearchGazette — every entry names its application (#105)', () => {
  // search-lgblauth.json is an LgblAuth page; served under state_era: legacy it stands in for
  // Lgbl, so that row also proves the value comes from the routing, not the hit.
  it.each([
    ['BgblAuth', 'search-bgblauth-celex.json', { number: '8/2026', part: 'part1' }],
    ['BgblPdf', 'search-bgblpdf-1-1945.json', { number: '1/1945' }],
    [
      'BgblAlt',
      'search-bgblalt.json',
      { published_from: '1940-01-01', published_to: '1940-12-31' },
    ],
    ['LgblAuth', 'search-lgblauth.json', { scope: 'salzburg' }],
    ['Lgbl', 'search-lgblauth.json', { scope: 'salzburg', state_era: 'legacy' }],
    ['LgblNO', 'search-lgblno.json', { scope: 'niederoesterreich', state_era: 'legacy' }],
    ['Vbl', 'search-vbl.json', { scope: 'tirol', series: 'ordinance_gazette' }],
    ['Bvb', 'search-bvb.json', { scope: 'district' }],
    ['GrA', 'search-gra.json', { scope: 'municipal' }],
  ] as const)(
    'gives every %s row application equal to servedApplication, on both surfaces',
    async (application, name, input) => {
      searchGazette.mockResolvedValue(parseSearchResponse(fixture(name)));
      const result = await runToolContract(risSearchGazette, input as never);
      expect(result.isError).not.toBe(true);
      const structured = result.structuredContent as { servedApplication: string };
      expect(structured.servedApplication).toBe(application);
      const { results } = risSearchGazette.output.parse(result.structuredContent);
      expect(results.length).toBeGreaterThan(0);
      const read = readCommonMark(contentText(result));
      for (const record of results) {
        expect(record.application).toBe(application);
        expect(read).toContain(
          `⟨strong⟩Document:⟨/strong⟩ ${record.document_number} (${application})`,
        );
      }
    },
  );

  it('points document_number at the record’s own application field', () => {
    const { shape } = risSearchGazette.output.shape.results.element;
    expect(shape.document_number.description).toContain(
      'pass together with application to ris_get_document',
    );
    expect(shape.application.description).toContain('ris_get_document');
  });
});

describe('risSearchGazette — content[] reads back RIS text verbatim (#79)', () => {
  it('reads back every hostile-shaped field of federal, historical, state, district, and municipal entries', async () => {
    const pick = (name: string) => parseSearchResponse(fixture(name)).hits[0]!;
    const federal = pick('search-bgblauth-celex.json');
    const hits = [
      {
        ...hostileHit(federal, 0, { title: HOSTILE_TEXT.multiLineTitle }),
        documentNumber: `~~${federal.documentNumber}~~`,
        submitter: HOSTILE_TEXT.pipeAndBackslash,
      },
      hostileHit(pick('search-bgblalt.json'), 1, { title: HOSTILE_TEXT.listOpener }),
      hostileHit(pick('search-lgblno.json'), 2, {}),
      hostileHit(pick('search-bvb.json'), 3, {}),
      hostileHit(pick('search-gra.json'), 4, { municipality: HOSTILE_TEXT.blockMarkers }),
    ];
    searchGazette.mockResolvedValue({ hits, page: 1, pageSize: 20, total: hits.length });
    const result = await runToolContract(risSearchGazette, { scope: 'federal' });
    expect(result.isError).not.toBe(true);
    const { results } = risSearchGazette.output.parse(result.structuredContent);
    // structuredContent relays the RIS strings as written.
    expect(results[0]).toMatchObject({
      document_number: `~~${federal.documentNumber}~~`,
      issuer: HOSTILE_TEXT.pipeAndBackslash,
      title: HOSTILE_TEXT.multiLineTitle,
    });
    expect(results[1]!.alex_url).toMatch(WEB_URL);
    expect(results[4]!.municipality).toBe(HOSTILE_TEXT.blockMarkers);

    const blocks = expectReadBack(result, results);
    results.forEach((record, i) => {
      const read = readCommonMark(blocks[i]!);
      expect(
        read.startsWith(`⟨heading_open⟩\n\n${record.document_number}\n\n⟨heading_close⟩`),
      ).toBe(true);
      if (record.title !== undefined) {
        expect(read).toContain(`⟨strong⟩Title:⟨/strong⟩ ${record.title}\n`);
      }
    });
    expect(readCommonMark(blocks[1]!)).toContain(
      `⟨strong⟩ÖNB scan:⟨/strong⟩ ⟨a⟩${results[1]!.alex_url}⟨/a⟩`,
    );
  });
});

describe('risSearchGazette — BgblAlt query-to-title routing and notice (#122)', () => {
  const QUERY_TO_TITLE_NOTICE =
    'BgblAlt (1848–1940) is metadata-only with no full text, so query searched titles (Titel, which uses German boolean operators UND/ODER/NICHT, not English AND/OR/NOT).';
  const QUERY_DROPPED_NOTICE =
    'BgblAlt (1848–1940) is metadata-only with no full text, so title was applied and query was not applied.';

  it.each([
    [
      'BgblAuth',
      'search-bgblauth-2004-01.json',
      { published_from: '2004-01-01', published_to: '2004-01-31', query: 'Datenschutz' },
    ],
    [
      'BgblPdf',
      'search-bgblpdf-2003-12.json',
      { published_from: '2003-12-01', published_to: '2003-12-31', query: 'Datenschutz' },
    ],
  ] as const)(
    'forwards query as Suchworte unchanged on %s with no BgblAlt notice',
    async (application, fixtureName, input) => {
      let builtParams: Readonly<Record<string, string>> | undefined;
      searchGazette.mockImplementation(async (params: GazetteSearchParams) => {
        builtParams = buildGazetteRequest(params).params;
        return parseSearchResponse(fixture(fixtureName));
      });

      const result = await runToolContract(risSearchGazette, input);
      expect(result.isError).not.toBe(true);
      expect(searchGazette).toHaveBeenCalledTimes(1);
      expect(builtParams).toMatchObject({
        Applikation: application,
        Suchworte: 'Datenschutz',
      });
      expect(builtParams?.['Titel']).toBeUndefined();
      expect(result.structuredContent).not.toHaveProperty('notice');
      expect(contentText(result)).not.toContain('metadata-only');
    },
  );

  it('routes query to Titel with a notice on BgblAlt when title is omitted (one upstream request)', async () => {
    let builtParams: Readonly<Record<string, string>> | undefined;
    searchGazette.mockImplementation(async (params: GazetteSearchParams) => {
      builtParams = buildGazetteRequest(params).params;
      return parseSearchResponse(fixture('search-bgblalt.json'));
    });

    const result = await runToolContract(risSearchGazette, {
      published_from: '1914-08-01',
      published_to: '1918-11-30',
      query: 'Geschwornengerichte',
      sort_by: 'published',
      sort_direction: 'ascending',
    });

    expect(result.isError).not.toBe(true);
    expect(searchGazette).toHaveBeenCalledTimes(1);
    expect(builtParams).toMatchObject({
      Applikation: 'BgblAlt',
      'Kundgemacht.Bis': '1918-11-30',
      'Kundgemacht.Von': '1914-08-01',
      'Sortierung.SortDirection': 'Ascending',
      'Sortierung.SortedByColumn': 'Kundmachungsdatum',
      Titel: 'Geschwornengerichte',
    });
    expect(builtParams?.['Suchworte']).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      notice: QUERY_TO_TITLE_NOTICE,
      page: 1,
      pageSize: 10,
      servedApplication: 'BgblAlt',
      totalCount: 28547,
      truncated: true,
    });
    const text = contentText(result);
    expect(text.split('\n')).toContain(`> ${QUERY_TO_TITLE_NOTICE}`);
    expect(readCommonMark(text)).toContain(QUERY_TO_TITLE_NOTICE);
  });

  it('also routes query to Titel when a pre-1941 number selects BgblAlt', async () => {
    let builtParams: Readonly<Record<string, string>> | undefined;
    searchGazette.mockImplementation(async (params: GazetteSearchParams) => {
      builtParams = buildGazetteRequest(params).params;
      return parseSearchResponse(fixture('search-bgblalt-1-1930.json'));
    });

    const result = await runToolContract(risSearchGazette, {
      number: '1/1930',
      query: 'Wiederverlautbarung',
    });

    expect(result.isError).not.toBe(true);
    expect(searchGazette).toHaveBeenCalledTimes(1);
    expect(builtParams).toMatchObject({
      Applikation: 'BgblAlt',
      Gesetzblattnummer: '1/1930',
      Titel: 'Wiederverlautbarung',
    });
    expect(builtParams?.['Suchworte']).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      notice: QUERY_TO_TITLE_NOTICE,
      servedApplication: 'BgblAlt',
    });
  });

  it('keeps title, omits Suchworte, and emits a not-applied notice when both title and query are set on BgblAlt', async () => {
    let builtParams: Readonly<Record<string, string>> | undefined;
    searchGazette.mockImplementation(async (params: GazetteSearchParams) => {
      builtParams = buildGazetteRequest(params).params;
      return parseSearchResponse(fixture('search-bgblalt.json'));
    });

    const result = await runToolContract(risSearchGazette, {
      published_from: '1914-08-01',
      published_to: '1918-11-30',
      query: '**[raw](https://example.invalid)** xyzqqq',
      title: 'Geschwornengerichte',
    });

    expect(result.isError).not.toBe(true);
    expect(searchGazette).toHaveBeenCalledTimes(1);
    expect(builtParams).toMatchObject({
      Applikation: 'BgblAlt',
      Titel: 'Geschwornengerichte',
    });
    expect(builtParams?.['Suchworte']).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      notice: QUERY_DROPPED_NOTICE,
      servedApplication: 'BgblAlt',
    });
    const text = contentText(result);
    expect(text.split('\n')).toContain(`> ${QUERY_DROPPED_NOTICE}`);
    expect(text).not.toContain('xyzqqq');
    expect(text).not.toContain('example.invalid');
    expect(readCommonMark(text)).toContain(QUERY_DROPPED_NOTICE);
  });

  it('joins page_size, BgblAlt query, and zero-hit notices in order without overwriting', async () => {
    searchGazette.mockImplementation(async (params: GazetteSearchParams) => {
      buildGazetteRequest(params);
      return parseSearchResponse(fixture('search-zero-hits.json'));
    });

    const result = await runToolContract(risSearchGazette, {
      page_size: 5,
      published_from: '1914-08-01',
      published_to: '1918-11-30',
      query: 'Geschwornengerichte',
    });

    expect(result.isError).not.toBe(true);
    const expectedNotice = [
      'page_size 5 served as 10 — this server serves pages of 10 or 20 documents, so page steps through pages of 10.',
      QUERY_TO_TITLE_NOTICE,
      '0 gazette entries matched. Range served by BgblAlt 1848–1940; pre-1848 gazettes are not in RIS. BgblAlt is metadata-only — hits carry no content_urls, and the scans are ÖNB-hosted, linked as alex_url.',
    ].join(' ');
    expect(result.structuredContent).toMatchObject({
      notice: expectedNotice,
      results: [],
      servedApplication: 'BgblAlt',
      totalCount: 0,
    });
    const text = contentText(result);
    expect(text.split('\n')).toContain(`> ${expectedNotice}`);
    expect(readCommonMark(text)).toContain(expectedNotice);
  });

  it('emits no BgblAlt query notice when title is set without query', async () => {
    searchGazette.mockImplementation(async (params: GazetteSearchParams) => {
      buildGazetteRequest(params);
      return parseSearchResponse(fixture('search-bgblalt.json'));
    });

    const result = await runToolContract(risSearchGazette, {
      published_from: '1914-08-01',
      published_to: '1918-11-30',
      title: 'Geschwornengerichte',
    });

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).not.toHaveProperty('notice');
  });

  it('keeps the reversed-window short-circuit without adding a BgblAlt query notice', async () => {
    const result = await runToolContract(risSearchGazette, {
      published_from: '1930-01-01',
      published_to: '1920-01-01',
      query: 'Geschwornengerichte',
    });

    expect(result.isError).not.toBe(true);
    expect(searchGazette).not.toHaveBeenCalled();
    expect(result.structuredContent).toMatchObject({
      servedApplication: 'BgblAlt',
      totalCount: 0,
    });
    expect((result.structuredContent as { notice: string }).notice).not.toContain('metadata-only');
  });

  it('preserves out-of-range page recovery when query is routed on BgblAlt', async () => {
    searchGazette.mockRejectedValue(
      validationError('Die Seitennummer ist höher als die Anzahl der verfügbaren Seiten', {}),
    );
    const err = await contractError(risSearchGazette, {
      page: 99,
      published_from: '1914-08-01',
      published_to: '1918-11-30',
      query: 'Geschwornengerichte',
    });
    expect(err.data).toMatchObject({ reason: 'invalid_query' });
    expect(err.data?.recovery).toMatchObject({
      hint: expect.stringMatching(/^For a page past the end, request a lower page/u),
    });
  });

  it('rejects a blank query on BgblAlt at input validation before routing', async () => {
    const result = await runToolContract(risSearchGazette, {
      published_from: '1914-08-01',
      published_to: '1918-11-30',
      query: '   ',
    });
    expectArgumentRejection(result, ['query: ', 'omit the field to leave it unfiltered']);
    expect(searchGazette).not.toHaveBeenCalled();
  });

  it('documents BgblAlt no-full-text behavior in tool, query, and notice descriptions', () => {
    expect(risSearchGazette.description).toContain('no full text');
    expect(risSearchGazette.description).toContain('published_from/published_to');
    expect(risSearchGazette.input.shape.query.description).toContain('BgblAlt');
    expect(risSearchGazette.input.shape.query.description).toContain('no full text');
    expect(risSearchGazette.input.shape.query.description).toContain('UND/ODER/NICHT');
    expect(risSearchGazette.enrichment?.notice?.description).toContain('BgblAlt');
  });
});
