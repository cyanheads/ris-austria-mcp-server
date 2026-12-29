/**
 * @fileoverview Tests for the ris_search_legislation tool — local scope/version-filter
 * guards (rejected before any network call), in_force_as_of defaulting, error-contract
 * mapping, zero-hit notices, and record-mapping/format() parity. The RIS service module
 * is mocked so the suite is fully offline; success-path fixtures are run through the real
 * normalizer so results stay realistic.
 * @module tests/tools/ris-search-legislation.tool.test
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
import { z } from 'zod';

import {
  type LegislationRecord,
  risSearchLegislation,
} from '@/mcp-server/tools/definitions/ris-search-legislation.tool.js';
import { parseSearchResponse } from '@/services/ris/normalizer.js';
import {
  buildLegislationRequest,
  type LegislationSearchParams,
} from '@/services/ris/request-builder.js';
import type { RisBundesrechtMetadata, RisSearchResult } from '@/services/ris/types.js';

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
  PAGE_ONE,
  readCommonMark,
  successNotice,
  type TotalOf,
  WEB_URL,
} from './_wire.js';

const { searchLegislation } = vi.hoisted(() => ({ searchLegislation: vi.fn() }));

vi.mock('@/services/ris/ris-service.js', () => ({
  getRisService: () => ({ searchLegislation }),
}));

function fixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`../fixtures/ris/${name}`, import.meta.url), 'utf8'));
}

/** Read a fixture as the raw body text RIS puts on the wire. */
function rawFixture(name: string): string {
  return readFileSync(new URL(`../fixtures/ris/${name}`, import.meta.url), 'utf8');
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

/** Await a handler call expected to reject, and narrow the rejection to an McpError. */
async function captureError(result: unknown | Promise<unknown>): Promise<McpError> {
  const err = await Promise.resolve(result).catch((e: unknown) => e);
  if (!(err instanceof McpError)) throw new Error('unreachable — expected an McpError');
  return err;
}

beforeEach(() => {
  searchLegislation.mockReset();
});

it('suggests an umlaut spelling on a miss without changing the request (#164)', async () => {
  searchLegislation.mockResolvedValue(parseSearchResponse(fixture('search-zero-hits.json')));
  const result = await runToolContract(risSearchLegislation, { title: 'Aerzte*' });
  expect(searchLegislation).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(searchLegislation.mock.calls[0]![0])).toContain('Aerzte*');
  expect(result.structuredContent).toMatchObject({ notice: expect.stringContaining('Ärzte*') });
  expect(readCommonMark(contentText(result))).toContain('Ärzte*');
});

it('searches a typographic phrase with straight quotes and reports it once (#157)', async () => {
  searchLegislation.mockResolvedValue(parseSearchResponse(fixture('search-zero-hits.json')));
  const result = await runToolContract(risSearchLegislation, {
    language: 'english',
    query: '„höhere Gewalt“ UND "mehr Geld"',
  });
  expect(searchLegislation).toHaveBeenCalledTimes(1);
  expect(searchLegislation.mock.calls[0]![0]).toMatchObject({
    query: '"höhere Gewalt" UND "mehr Geld"',
  });
  expect(result.structuredContent).toMatchObject({
    notice: expect.stringContaining('straight double quotes'),
  });
  expect(contentText(result).match(/straight double quotes/g)).toHaveLength(1);
});

it('searches a decomposed umlaut as the composed one RIS indexes, and names it so (#177)', async () => {
  searchLegislation.mockResolvedValue(parseSearchResponse(fixture('search-zero-hits.json')));
  const composed = await runToolContract(risSearchLegislation, { title: 'Ärztegesetz' });
  const decomposed = await runToolContract(risSearchLegislation, { title: 'A\u0308rztegesetz' });
  expect(searchLegislation.mock.calls[1]![0]).toMatchObject({ title: 'Ärztegesetz' });
  expect(searchLegislation.mock.calls[1]![0]).toEqual(searchLegislation.mock.calls[0]![0]);
  expect(decomposed.structuredContent).toEqual(composed.structuredContent);
  expect(contentText(decomposed)).toBe(contentText(composed));
});

it('never suggests a spelling change on a hit (#164)', async () => {
  searchLegislation.mockResolvedValue(
    parseSearchResponse(fixture('search-brkons-dsg-section-1.json')),
  );
  const result = await runToolContract(risSearchLegislation, { query: 'Israel' });
  expect(contentText(result)).not.toContain('Isräl');
  expect(result.structuredContent).not.toHaveProperty('notice');
});

describe('reversed section ranges (#158)', () => {
  it.each([
    ['01300', '1293'],
    ['5a', '5'],
    ['5C', '5a'],
    ['§ 10', '§ 5'],
    ['9007199254740993', '9007199254740992'],
  ])('answers %s to %s locally with swapped bounds', async (section_from, section_to) => {
    searchLegislation.mockResolvedValue(parseSearchResponse(fixture('search-zero-hits.json')));
    for (const scope of ['federal', 'wien'] as const) {
      const result = await runToolContract(risSearchLegislation, {
        scope,
        section_from,
        section_to,
        page: 3,
        page_size: 50,
        include_all_versions: true,
        in_force_as_of: '2026-01-01',
      });
      expect(searchLegislation).not.toHaveBeenCalled();
      expect(result.structuredContent).toMatchObject({
        totalCount: 0,
        results: [],
        page: 3,
        pageSize: 20,
      });
      const notice = successNotice(result);
      expect(notice).toMatch(/page_size.*in_force_as_of.*reversed/);
      expect(notice).toContain(
        `section_from ${section_to.replace('§ ', '')}, section_to ${section_from.replace('§ ', '')}`,
      );
      expect(notice).not.toMatch(/searched|repealed/);
    }
  });

  it.each([
    ['9', '10'],
    ['005A', '5a'],
    ['X', 'IV'],
    ['12xy', '11'],
    ['8', undefined],
  ])('preserves %s to %s', async (section_from, section_to) => {
    searchLegislation.mockResolvedValue(parseSearchResponse(fixture('search-zero-hits.json')));
    await runToolContract(risSearchLegislation, { section_from, section_to });
    expect(searchLegislation).toHaveBeenCalledTimes(1);
  });
});

describe('risSearchLegislation — local guards (no service call)', () => {
  it('rejects language: english combined with a non-federal scope', async () => {
    const ctx = createMockContext({ errors: risSearchLegislation.errors });
    const input = risSearchLegislation.input.parse({ language: 'english', scope: 'wien' });
    const err = await captureError(risSearchLegislation.handler(input, ctx));
    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.data).toMatchObject({ reason: 'scope_filter_mismatch' });
    expect(err.message).toContain("scope: 'wien'");
    expect(err.message).toContain('Erv');
    expect(searchLegislation).not.toHaveBeenCalled();
  });

  it('rejects municipality combined with scope: federal', async () => {
    const ctx = createMockContext({ errors: risSearchLegislation.errors });
    const input = risSearchLegislation.input.parse({ municipality: 'Graz', scope: 'federal' });
    const err = await captureError(risSearchLegislation.handler(input, ctx));
    expect(err.data).toMatchObject({ reason: 'scope_filter_mismatch' });
    expect(err.message).toContain('Graz');
    expect(err.message).toContain("scope: 'federal'");
    expect(searchLegislation).not.toHaveBeenCalled();
  });

  it('rejects a consolidated-only filter (law_id) combined with municipality', async () => {
    const ctx = createMockContext({ errors: risSearchLegislation.errors });
    const input = risSearchLegislation.input.parse({
      municipality: 'Graz',
      scope: 'wien',
      law_id: '10001597',
    });
    const err = await captureError(risSearchLegislation.handler(input, ctx));
    expect(err.data).toMatchObject({ reason: 'scope_filter_mismatch' });
    expect(err.message).toContain('law_id');
    expect(err.message).toContain('Graz');
    expect(searchLegislation).not.toHaveBeenCalled();
  });

  it('rejects a consolidated-only filter (section_from) combined with language: english', async () => {
    const ctx = createMockContext({ errors: risSearchLegislation.errors });
    const input = risSearchLegislation.input.parse({ language: 'english', section_from: '6' });
    const err = await captureError(risSearchLegislation.handler(input, ctx));
    expect(err.data).toMatchObject({ reason: 'scope_filter_mismatch' });
    expect(err.message).toContain('section_from');
    expect(err.message).toContain("language: 'english'");
    expect(searchLegislation).not.toHaveBeenCalled();
  });

  it('rejects in_force_as_of combined with language: english', async () => {
    const ctx = createMockContext({ errors: risSearchLegislation.errors });
    const input = risSearchLegislation.input.parse({
      language: 'english',
      in_force_as_of: '2020-01-01',
    });
    const err = await captureError(risSearchLegislation.handler(input, ctx));
    expect(err.data).toMatchObject({ reason: 'scope_filter_mismatch' });
    expect(err.message).toContain('in_force_as_of');
    expect(err.message).toContain("language: 'english'");
    expect(searchLegislation).not.toHaveBeenCalled();
  });

  it('rejects a force-window combined with in_force_as_of (version filters are exclusive)', async () => {
    const ctx = createMockContext({ errors: risSearchLegislation.errors });
    const input = risSearchLegislation.input.parse({
      entered_force_from: '2020-01-01',
      in_force_as_of: '2021-06-01',
    });
    const err = await captureError(risSearchLegislation.handler(input, ctx));
    expect(err.data).toMatchObject({ reason: 'scope_filter_mismatch' });
    expect(err.message).toContain('entered_force_from');
    expect(err.message).toContain('in_force_as_of');
    expect(searchLegislation).not.toHaveBeenCalled();
  });

  it('rejects a force-window combined with include_all_versions', async () => {
    const ctx = createMockContext({ errors: risSearchLegislation.errors });
    const input = risSearchLegislation.input.parse({
      left_force_to: '2021-01-01',
      include_all_versions: true,
    });
    const err = await captureError(risSearchLegislation.handler(input, ctx));
    expect(err.data).toMatchObject({ reason: 'scope_filter_mismatch' });
    expect(err.message).toContain('left_force_to');
    expect(err.message).toContain('include_all_versions');
    expect(searchLegislation).not.toHaveBeenCalled();
  });
});

describe('risSearchLegislation — reversed force windows (#92)', () => {
  it('names both reversed force windows in one notice, without a RIS request', async () => {
    const result = await runToolContract(risSearchLegislation, {
      title: 'DSG',
      entered_force_from: '2026-06-30',
      entered_force_to: '2026-01-01',
      left_force_from: '2025-12-31',
      left_force_to: '2025-07-01',
    });
    const notice =
      'entered_force_from 2026-06-30 is after entered_force_to 2026-01-01; left_force_from 2025-12-31 is after left_force_to 2025-07-01 — a reversed window holds no dates, so nothing matches and RIS was not queried. Retry with the bounds swapped: entered_force_from 2026-01-01, entered_force_to 2026-06-30; left_force_from 2025-07-01, left_force_to 2025-12-31.';

    expect(result.isError).not.toBe(true);
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(result.structuredContent).toMatchObject({
      notice,
      page: 1,
      pageSize: 20,
      results: [],
      totalCount: 0,
    });
    expect(contentText(result).split('\n')).toContain(`> ${notice}`);
  });

  it('still rejects a reversed window beside in_force_as_of as scope_filter_mismatch', async () => {
    const ctx = createMockContext({ errors: risSearchLegislation.errors });
    const input = risSearchLegislation.input.parse({
      entered_force_from: '2026-06-30',
      entered_force_to: '2026-01-01',
      in_force_as_of: '2026-03-01',
    });
    const err = await captureError(risSearchLegislation.handler(input, ctx));
    expect(err.data).toMatchObject({ reason: 'scope_filter_mismatch' });
    expect(err.message).toContain('in_force_as_of');
    expect(searchLegislation).not.toHaveBeenCalled();
  });
});

describe('risSearchLegislation — in_force_as_of defaulting', () => {
  const zeroHitsResult = parseSearchResponse(fixture('search-zero-hits.json'));

  beforeEach(() => {
    searchLegislation.mockResolvedValue(zeroHitsResult);
  });

  it('defaults to today in Austria and echoes appliedInForceAsOf when omitted', async () => {
    const ctx = createMockContext({ errors: risSearchLegislation.errors });
    const input = risSearchLegislation.input.parse({ query: 'Test' });
    await risSearchLegislation.handler(input, ctx);
    expect(getEnrichment(ctx).appliedInForceAsOf).toBe(todayInAustria());
  });

  it('suppresses the echo when include_all_versions is true', async () => {
    const ctx = createMockContext({ errors: risSearchLegislation.errors });
    const input = risSearchLegislation.input.parse({ include_all_versions: true });
    await risSearchLegislation.handler(input, ctx);
    expect(getEnrichment(ctx).appliedInForceAsOf).toBeUndefined();
  });

  it('suppresses the echo when a force-window is set', async () => {
    const ctx = createMockContext({ errors: risSearchLegislation.errors });
    const input = risSearchLegislation.input.parse({ entered_force_from: '2020-01-01' });
    await risSearchLegislation.handler(input, ctx);
    expect(getEnrichment(ctx).appliedInForceAsOf).toBeUndefined();
  });

  it('suppresses the echo for language: english', async () => {
    const ctx = createMockContext({ errors: risSearchLegislation.errors });
    const input = risSearchLegislation.input.parse({ language: 'english' });
    await risSearchLegislation.handler(input, ctx);
    expect(getEnrichment(ctx).appliedInForceAsOf).toBeUndefined();
  });

  it('treats all versions as a no-op in English while still rejecting an explicit date', async () => {
    const english = { language: 'english', title: 'Data Protection' } as const;
    const plain = await runToolContract(risSearchLegislation, english);
    const withHistory = await runToolContract(risSearchLegislation, {
      ...english,
      include_all_versions: true,
    });
    expect(withHistory.structuredContent).toEqual(plain.structuredContent);
    expect(searchLegislation.mock.calls.map(([params]) => params)).toEqual([
      { application: 'Erv', title: 'Data Protection' },
      { application: 'Erv', title: 'Data Protection' },
    ]);

    const error = await contractError(risSearchLegislation, {
      ...english,
      include_all_versions: true,
      in_force_as_of: '2020-01-01',
    });
    expect(error.data).toMatchObject({ reason: 'scope_filter_mismatch' });
    expect(searchLegislation).toHaveBeenCalledTimes(2);
  });
});

describe('risSearchLegislation — all-versions override (#131)', () => {
  const override = { in_force_as_of: '2020-01-01', include_all_versions: true } as const;
  const notice =
    'Ignored in_force_as_of (2020-01-01) because include_all_versions searches every version.';

  it('keeps the all-versions request and combines the override with paging and zero-hit guidance', async () => {
    searchLegislation.mockResolvedValue(parseSearchResponse(fixture('search-zero-hits.json')));
    const search = { title: 'DSG', section_from: '1', section_to: '1', page_size: 12 };
    const history = await runToolContract(risSearchLegislation, {
      ...search,
      include_all_versions: true,
    });
    const combined = await runToolContract(risSearchLegislation, { ...search, ...override });
    expect(searchLegislation).toHaveBeenCalledTimes(2);
    const [historyParams, combinedParams] = searchLegislation.mock.calls.map(([params]) => params);
    expect(combinedParams).toEqual(historyParams);
    expect(combinedParams).not.toHaveProperty('inForceAsOf');
    expect(combined.structuredContent).not.toHaveProperty('appliedInForceAsOf');
    expect(history.structuredContent).not.toMatchObject({
      notice: expect.stringContaining(notice),
    });
    const { notice: combinedNotice } = z
      .object({ notice: z.string() })
      .parse(combined.structuredContent);
    expect(combinedNotice).toMatch(/page_size.*Ignored in_force_as_of.*0 documents matched\./u);
    expect(combinedNotice).toContain(notice);
    expect(contentText(combined)).toContain(combinedNotice);
  });

  it('adds the override to the local municipal coverage notice without querying RIS', async () => {
    const result = await runToolContract(risSearchLegislation, {
      scope: 'tirol',
      municipality: 'Innsbruck',
      ...override,
    });
    expect(result.structuredContent).not.toHaveProperty('appliedInForceAsOf');
    const { notice: municipalNotice } = z
      .object({ notice: z.string() })
      .parse(result.structuredContent);
    expect(municipalNotice).toContain(notice);
    expect(municipalNotice).toContain('RIS was not queried');
    expect(contentText(result)).toContain(municipalNotice);
    expect(searchLegislation).not.toHaveBeenCalled();
  });

  it('explains the override in force-window recovery while still rejecting the window', async () => {
    const args = { ...override, entered_force_from: '2021-01-01' };
    const error = await contractError(risSearchLegislation, args);
    expect(error.data).toMatchObject({
      reason: 'scope_filter_mismatch',
      recovery: { hint: expect.stringContaining('include_all_versions overrides in_force_as_of') },
    });
    const result = await runToolContract(risSearchLegislation, args);
    expect(contentText(result)).toContain('include_all_versions overrides in_force_as_of');
    expect(searchLegislation).not.toHaveBeenCalled();
  });
});

describe('risSearchLegislation — a sort_direction without sort_by (#140)', () => {
  const CASES: [args: Record<string, unknown>, expected: string][] = [
    [
      { title: 'DSG' },
      "because it applies only with sort_by — RIS's default order applies. To sort this search, set sort_by to section or in_force_date.",
    ],
    [
      { title: 'BauG', scope: 'steiermark' },
      "because it applies only with sort_by — RIS's default order applies. To sort this search, set sort_by to section or in_force_date.",
    ],
  ];

  const call = async (args: Record<string, unknown>, payload = 'search-brkons-multi.json') => {
    searchLegislation.mockReset();
    searchLegislation.mockResolvedValue(parseSearchResponse(fixture(payload)));
    const result = await runToolContract(risSearchLegislation, args);
    return { notice: successNotice(result), params: searchLegislation.mock.calls[0]?.[0] };
  };

  it.each(CASES)('discloses the ignored direction: %j', async (args, expected) => {
    const lone = await call({ ...args, sort_direction: 'ascending' });
    expect(lone.notice).toContain(`Ignored sort_direction (ascending) ${expected}`);
    // The first page is the one RIS serves without a direction: the builder sends none on its own.
    expect(buildLegislationRequest(lone.params)).toEqual(
      buildLegislationRequest((await call(args)).params),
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

  it.each([[{}], [{ sort_by: 'section' }], [{ sort_by: 'section', sort_direction: 'ascending' }]])(
    'adds nothing for %j',
    async (sort) => {
      expect((await call({ title: 'DSG', ...sort })).notice).not.toContain('sort_direction');
    },
  );

  it.each([
    [{ municipality: 'Graz', scope: 'steiermark' }],
    [{ language: 'english', title: 'Data' }],
  ])('still rejects the direction where sorting is not offered: %j', async (args) => {
    const error = await contractError(risSearchLegislation, {
      ...args,
      sort_direction: 'ascending',
    });
    expect(error.data).toMatchObject({ reason: 'scope_filter_mismatch' });
  });
});

describe('risSearchLegislation — a section_type without a section range (#140)', () => {
  const call = async (args: Record<string, unknown>) => {
    searchLegislation.mockResolvedValue(parseSearchResponse(fixture('search-brkons-multi.json')));
    return successNotice(await runToolContract(risSearchLegislation, { title: 'DSG', ...args }));
  };

  it.each([['Anlage'], ['Artikel'], ['Paragraph']])(
    'discloses the ignored type: %s',
    async (type) => {
      expect(await call({ section_type: type })).toBe(
        `Ignored section_type (${type}) because it applies only to a section range — set section_from or section_to.`,
      );
    },
  );

  // Alle asks for every section kind, which is what a search without a range returns.
  it.each([
    [{}],
    [{ section_type: 'Alle' }],
    [{ section_type: 'Anlage', section_from: '1' }],
    [{ section_type: 'Anlage', section_to: '3' }],
  ])('adds nothing for %j', async (args) => {
    expect(await call(args)).not.toContain('section_type');
  });

  it('follows the page-size and version sentences and precedes the direction', async () => {
    expect(
      await call({
        section_type: 'Anlage',
        sort_direction: 'ascending',
        page_size: 50,
        include_all_versions: true,
        in_force_as_of: '2020-01-01',
      }),
    ).toMatch(
      /^page_size 50 .* Ignored in_force_as_of .* Ignored section_type .* Ignored sort_direction /u,
    );
  });
});

describe('risSearchLegislation — error mapping', () => {
  // The handler's `.catch()` re-maps in-band RIS errors surfaced by the service onto this
  // tool's declared contract: a Client error (ValidationError) becomes invalid_query
  // (ValidationError) and a transport/Server error (ServiceUnavailable) becomes
  // upstream_error — each carrying the original RIS message plus reason + recovery on the wire.
  it('maps a service ValidationError rejection to the invalid_query contract error', async () => {
    const upstreamError = validationError("The 'FassungVom' element is invalid.", {
      risApplication: 'BrKons',
    });
    searchLegislation.mockRejectedValue(upstreamError);
    const ctx = createMockContext({ errors: risSearchLegislation.errors });
    const input = risSearchLegislation.input.parse({ query: 'Datenschutz' });
    const err = await captureError(risSearchLegislation.handler(input, ctx));
    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.data).toMatchObject({ reason: 'invalid_query' });
    expect(err.message).toContain("'FassungVom' element is invalid.");
  });

  it('maps a service ServiceUnavailable rejection to the upstream_error contract error', async () => {
    const upstreamError = serviceUnavailable('RIS returned a non-JSON response.', {});
    searchLegislation.mockRejectedValue(upstreamError);
    const ctx = createMockContext({ errors: risSearchLegislation.errors });
    const input = risSearchLegislation.input.parse({ query: 'Datenschutz' });
    const err = await captureError(risSearchLegislation.handler(input, ctx));
    expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(err.data).toMatchObject({ reason: 'upstream_error', retryable: true });
  });

  it('maps a fetch deadline to upstream_timeout, keeping -32004 on the wire', async () => {
    // fetchWithTimeout classifies its own deadline as Timeout, not ServiceUnavailable. A
    // widened upstream_error guard would report -32000 for it, since ctx.fail resolves the
    // code from the contract entry — so the deadline needs its own declared reason.
    searchLegislation.mockRejectedValue(timeout('fetch GET https://data.bka.gv.at timed out.', {}));
    const err = await contractError(risSearchLegislation, { query: 'Datenschutz' });
    expect(err.code).toBe(JsonRpcErrorCode.Timeout);
    expect(err.data).toMatchObject({ reason: 'upstream_timeout', retryable: true });
    expect(err.data?.recovery).toMatchObject({
      hint: expect.stringContaining('retry the same search'),
    });
  });

  it('leads the recovery hint with the page for an out-of-range page (#30)', async () => {
    // End-to-end across the seam: the REAL service, fetch stubbed with RIS's verbatim HTTP
    // 500 body, so the assertion pins what a caller receives rather than a hand-built error.
    // RIS names no element for a page past the end, so "correct the parameter named in the
    // message" resolves to nothing and the four reference topics the hint used to end on
    // are dead ends. The page has to come first.
    const actual = await vi.importActual<typeof import('@/services/ris/ris-service.js')>(
      '@/services/ris/ris-service.js',
    );
    const realService = new actual.RisService('ris-austria-mcp-server/test');
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(new Response(rawFixture('error-500-page-overflow.json'), { status: 500 })),
      ),
    );
    searchLegislation.mockImplementation((params, ctx) =>
      realService.searchLegislation(params, ctx),
    );

    const err = await contractError(risSearchLegislation, { title: 'DSG', page: 9999 });

    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.data).toMatchObject({ reason: 'invalid_query' });
    expect(err.message).toContain('Seitennummer');
    expect(err.data?.recovery).toMatchObject({
      hint: expect.stringMatching(
        /^For a page past the end, request a lower page, starting from 1\./u,
      ),
    });
    vi.unstubAllGlobals();
  });

  it('leaves an unmapped service code untouched rather than folding it into a neighbour', async () => {
    // A code outside the contract must reach the framework classifier intact.
    searchLegislation.mockRejectedValue(new McpError(JsonRpcErrorCode.Conflict, 'Conflict.', {}));
    const ctx = createMockContext({ errors: risSearchLegislation.errors });
    const input = risSearchLegislation.input.parse({ query: 'Datenschutz' });
    const err = await captureError(risSearchLegislation.handler(input, ctx));
    expect(err.code).toBe(JsonRpcErrorCode.Conflict);
    expect(err.data?.reason).toBeUndefined();
  });
});

describe('risSearchLegislation — zero-hit notices', () => {
  const zeroHitsResult = parseSearchResponse(fixture('search-zero-hits.json'));

  beforeEach(() => {
    searchLegislation.mockResolvedValue(zeroHitsResult);
  });

  it('includes the in-force-date and query-wildcard guidance for a plain query', async () => {
    const ctx = createMockContext({ errors: risSearchLegislation.errors });
    const input = risSearchLegislation.input.parse({ query: 'Datenschutz*' });
    await risSearchLegislation.handler(input, ctx);
    const notice = getEnrichment(ctx).notice as string;
    expect(notice).toContain('0 documents matched.');
    expect(notice).toContain(`Only versions in force on ${todayInAustria()}`);
    expect(notice).toContain('wildcards are trailing-only');
  });

  it('names the full title as a retry for a title that matched nothing (#141)', async () => {
    const result = await runToolContract(risSearchLegislation, { title: 'PrivatstiftungsG' });
    const { notice } = result.structuredContent as { notice: string };
    expect(notice).toContain("'Privatstiftungsgesetz' for 'PrivatstiftungsG'");
  });

  it.each([
    ['german', 'boolean operators are UND/ODER/NICHT (AND/OR/NOT are not operators here)'],
    ['english', 'boolean operators are AND/OR/NOT (UND/ODER/NICHT are not operators here)'],
  ] as const)(
    'names the operators RIS evaluates under language: %s (#137)',
    async (language, operators) => {
      const result = await runToolContract(risSearchLegislation, {
        language,
        query: 'Datenschutz',
      });
      const { notice } = result.structuredContent as { notice: string };
      expect(notice).toContain(operators);
      expect(readCommonMark(contentText(result))).toContain(operators);
    },
  );

  it("preserves 'Datenschutz*' unescaped in content[] on zero-hit query guidance", async () => {
    const result = await runToolContract(risSearchLegislation, { query: 'Datenschutz*' });
    expect(result.isError).not.toBe(true);
    expect(contentText(result)).toContain("'Datenschutz*'");
    expect(contentText(result)).not.toContain(String.raw`Datenschutz\*`);
  });

  it('includes the title guidance fragment when title is set', async () => {
    const ctx = createMockContext({ errors: risSearchLegislation.errors });
    const input = risSearchLegislation.input.parse({ title: 'DSG' });
    await risSearchLegislation.handler(input, ctx);
    const notice = getEnrichment(ctx).notice as string;
    expect(notice).toContain('title matches title, short title, and abbreviation');
  });

  it('includes the municipal-coverage guidance when municipality is set', async () => {
    const ctx = createMockContext({ errors: risSearchLegislation.errors });
    const input = risSearchLegislation.input.parse({ municipality: 'Graz', scope: 'wien' });
    await risSearchLegislation.handler(input, ctx);
    const notice = getEnrichment(ctx).notice as string;
    expect(notice).toContain('Municipal coverage is selected norms in 7 Bundesländer');
  });

  it('includes the Erv coverage caveat for language: english', async () => {
    const ctx = createMockContext({ errors: risSearchLegislation.errors });
    const input = risSearchLegislation.input.parse({ language: 'english' });
    await risSearchLegislation.handler(input, ctx);
    const notice = getEnrichment(ctx).notice as string;
    expect(notice).toContain('Erv holds ~138 selected translations only');
  });

  it('includes the citation-lookup hint for a citation-shaped query', async () => {
    const ctx = createMockContext({ errors: risSearchLegislation.errors });
    const input = risSearchLegislation.input.parse({ query: '§ 6 DSG' });
    await risSearchLegislation.handler(input, ctx);
    const notice = getEnrichment(ctx).notice as string;
    expect(notice).toContain('ris_lookup_citation resolves it deterministically');
  });

  it('omits the in-force-date fragment when include_all_versions is set', async () => {
    const ctx = createMockContext({ errors: risSearchLegislation.errors });
    const input = risSearchLegislation.input.parse({ include_all_versions: true });
    await risSearchLegislation.handler(input, ctx);
    const notice = getEnrichment(ctx).notice as string;
    expect(notice).not.toContain('Only versions in force on');
  });
});

// RIS reads a missing Ausserkrafttretensdatum as the latest date and a missing
// Inkrafttretensdatum as the earliest, so a window open toward that side keeps every such
// version. The page is served as RIS sends it; the notice counts those rows and names the bound
// that closes the window.
describe('risSearchLegislation — undated versions under a one-sided force window (#98)', () => {
  /** search-brkons-multi.json: three versions, one of them with no Ausserkrafttretensdatum. */
  const LEFT_OPEN =
    '1 of 3 on this page has no in_force_until — without left_force_to, RIS returns all versions with no recorded end date for left_force_from, so totalCount counts them too. Add left_force_to to keep only versions that left force in the window.';
  /** The same three versions with their Inkrafttretensdatum removed. */
  const ENTERED_OPEN =
    '3 of 3 on this page have no in_force_from — without entered_force_from, RIS returns all versions with no recorded entry-into-force date for entered_force_to, so totalCount counts them too. Add entered_force_from to keep only versions that entered force in the window.';

  /** Run one call over the wire; return the records and the enrichment fields. */
  async function callWire(input: Record<string, unknown>) {
    const result = await runToolContract(risSearchLegislation, input as never);
    expect(result.isError).not.toBe(true);
    const { results } = risSearchLegislation.output.parse(result.structuredContent);
    return { result, results, structured: result.structuredContent as Record<string, unknown> };
  }

  /** The notice reaches content[] as one block-quoted trailer line a client reads as plain text. */
  function expectNoticeLine(
    result: Awaited<ReturnType<typeof runToolContract>>,
    notice: string,
  ): void {
    const lines = contentText(result).split('\n');
    expect(lines.filter((line) => line === `> ${notice}`)).toHaveLength(1);
    expect(readCommonMark(`> ${notice}`)).toBe(
      `⟨blockquote_open⟩\n\n${notice}\n\n⟨blockquote_close⟩`,
    );
  }

  /** search-brkons-multi.json with every version's Inkrafttretensdatum removed. */
  function undatedEntryPage(): RisSearchResult {
    const raw = fixture('search-brkons-multi.json') as {
      OgdSearchResult: {
        OgdDocumentResults: {
          OgdDocumentReference: {
            Data: { Metadaten: { Bundesrecht: { BrKons: { Inkrafttretensdatum?: string } } } };
          }[];
        };
      };
    };
    for (const doc of raw.OgdSearchResult.OgdDocumentResults.OgdDocumentReference) {
      delete doc.Data.Metadaten.Bundesrecht.BrKons.Inkrafttretensdatum;
    }
    return parseSearchResponse(raw);
  }

  it('counts the versions with no in_force_until under left_force_from alone, on both surfaces', async () => {
    searchLegislation.mockResolvedValue(parseSearchResponse(fixture('search-brkons-multi.json')));
    const { result, results, structured } = await callWire({ left_force_from: '2026-01-01' });
    expect(structured.notice).toBe(LEFT_OPEN);
    expectNoticeLine(result, LEFT_OPEN);
    // Served as RIS sent it: every row, the request, and the paging untouched.
    expect(results.map((r) => r.document_number)).toEqual([
      'NOR11013238',
      'NOR12158924',
      'NOR40148597',
    ]);
    expect(searchLegislation.mock.calls[0]![0]).toEqual({
      application: 'BrKons',
      leftForceFrom: '2026-01-01',
    });
    expect(structured).toMatchObject({
      page: 1,
      pageSize: 10,
      totalCount: 439471,
      truncated: true,
    });
  });

  it('counts the versions with no in_force_from under entered_force_to alone, on both surfaces', async () => {
    searchLegislation.mockResolvedValue(undatedEntryPage());
    const { result, results, structured } = await callWire({ entered_force_to: '1800-01-01' });
    expect(structured.notice).toBe(ENTERED_OPEN);
    expectNoticeLine(result, ENTERED_OPEN);
    expect(results).toHaveLength(3);
    expect(searchLegislation.mock.calls[0]![0]).toEqual({
      application: 'BrKons',
      enteredForceTo: '1800-01-01',
    });
    expect(structured).toMatchObject({ page: 1, pageSize: 10, totalCount: 439471 });
  });

  it('discloses the same rule under a state scope, sending the state search unchanged', async () => {
    searchLegislation.mockResolvedValue(
      parseSearchResponse(fixture('search-lrkons-abkuerzung.json')),
    );
    const { result, results, structured } = await callWire({
      left_force_from: '2026-01-01',
      scope: 'wien',
    });
    const notice =
      '4 of 4 on this page have no in_force_until — without left_force_to, RIS returns all versions with no recorded end date for left_force_from, so totalCount counts them too. Add left_force_to to keep only versions that left force in the window.';
    expect(structured.notice).toBe(notice);
    expectNoticeLine(result, notice);
    expect(results).toHaveLength(4);
    expect(searchLegislation.mock.calls[0]![0]).toEqual({
      application: 'LrKons',
      leftForceFrom: '2026-01-01',
      state: 'wien',
    });
    expect(structured).toMatchObject({ page: 1, pageSize: 20, totalCount: 4 });
  });

  it.each([
    ['a two-sided repeal window', { left_force_from: '2026-01-01', left_force_to: '2026-12-31' }],
    ['left_force_to alone', { left_force_to: '2026-12-31' }],
  ])('adds no notice under %s, though rows lack in_force_until', async (_label, input) => {
    searchLegislation.mockResolvedValue(parseSearchResponse(fixture('search-brkons-multi.json')));
    const { results, structured } = await callWire(input);
    expect(results.filter((r) => r.in_force_until === undefined)).toHaveLength(1);
    expect(structured).not.toHaveProperty('notice');
  });

  it.each([
    [
      'a two-sided entry window',
      { entered_force_from: '1700-01-01', entered_force_to: '1800-01-01' },
    ],
    ['entered_force_from alone', { entered_force_from: '1800-01-01' }],
  ])('adds no notice under %s, though rows lack in_force_from', async (_label, input) => {
    searchLegislation.mockResolvedValue(undatedEntryPage());
    const { results, structured } = await callWire(input);
    expect(results.filter((r) => r.in_force_from === undefined)).toHaveLength(3);
    expect(structured).not.toHaveProperty('notice');
  });

  it('states both rules when the window is open on both undated sides', async () => {
    searchLegislation.mockResolvedValue(undatedEntryPage());
    const { result, structured } = await callWire({
      entered_force_to: '2026-12-31',
      left_force_from: '2026-01-01',
    });
    const notice = `${ENTERED_OPEN} ${LEFT_OPEN}`;
    expect(structured.notice).toBe(notice);
    expectNoticeLine(result, notice);
  });

  it('leads with the page-size sentence, in one notice', async () => {
    searchLegislation.mockResolvedValue(parseSearchResponse(fixture('search-brkons-multi.json')));
    const { result, structured } = await callWire({ left_force_from: '2026-01-01', page_size: 50 });
    const notice = structured.notice as string;
    expect(notice.startsWith('page_size 50 served as 20 — ')).toBe(true);
    expect(notice.endsWith(` ${LEFT_OPEN}`)).toBe(true);
    expectNoticeLine(result, notice);
  });
});

describe('risSearchLegislation — text filters: "" omitted, whitespace-only rejected (#39, #138)', () => {
  /** Every optional free-text input: [field, the sibling input it needs, a value, builder key]. */
  const TEXT_FILTERS = [
    ['query', {}, ' Datenschutz UND DSGVO ', 'query'],
    ['title', {}, 'DSG', 'title'],
    ['municipality', { scope: 'wien' }, 'Wien', 'municipality'],
    ['section_from', {}, '6', 'sectionFrom'],
    ['section_to', {}, '1a', 'sectionTo'],
    ['law_id', {}, '10001597', 'lawId'],
    ['gazette_organ', {}, 'BGBl. I Nr.', 'gazetteOrgan'],
    ['index', {}, '10/10 Datenschutz', 'index'],
  ] as const;

  beforeEach(() => {
    searchLegislation.mockResolvedValue(parseSearchResponse(fixture('search-zero-hits.json')));
  });

  it.each(TEXT_FILTERS)(
    '%s: a non-blank value reaches RIS unchanged',
    async (field, base, value, key) => {
      const result = await runToolContract(risSearchLegislation, {
        ...base,
        [field]: value,
      } as never);
      expect(result.isError).not.toBe(true);
      expect(searchLegislation).toHaveBeenCalledTimes(1);
      expect(searchLegislation.mock.calls[0]![0]).toMatchObject({ [key]: value });
    },
  );

  it.each(TEXT_FILTERS)(
    '%s: "" reads as omitted over runToolContract while direct .safeParse("") still rejects',
    async (field, base, _value, key) => {
      expect(risSearchLegislation.input.safeParse({ ...base, [field]: '' }).success).toBe(false);
      const omitted = await runToolContract(risSearchLegislation, { ...base } as never);
      const omittedParams = searchLegislation.mock.calls[0]![0];
      searchLegislation.mockClear();
      const result = await runToolContract(risSearchLegislation, { ...base, [field]: '' } as never);
      expect(result.isError).not.toBe(true);
      expect(searchLegislation).toHaveBeenCalledTimes(1);
      expect(searchLegislation.mock.calls[0]![0]).toEqual(omittedParams);
      expect(searchLegislation.mock.calls[0]![0]).not.toHaveProperty(key);
      expect(result.structuredContent).toEqual(omitted.structuredContent);
      expect(contentText(result)).toBe(contentText(omitted));
    },
  );

  it.each(
    TEXT_FILTERS.flatMap((row) =>
      ['   ', '\t\n', '\u00A0\u3000'].map((blank) => [row[0], blank, row[1]] as const),
    ),
  )('%s: %j is rejected over the wire before any RIS call', async (field, blank, base) => {
    const result = await runToolContract(risSearchLegislation, {
      ...base,
      [field]: blank,
    } as never);
    expectArgumentRejection(result, [`${field}: `, 'omit the field to leave it unfiltered']);
    expect(searchLegislation).not.toHaveBeenCalled();
  });

  it('reads municipality: "" under a state scope as omitted, searching consolidated state law (LrKons)', async () => {
    const omitted = await runToolContract(risSearchLegislation, { scope: 'wien' });
    const omittedParams = searchLegislation.mock.calls[0]![0];
    searchLegislation.mockClear();
    const result = await runToolContract(risSearchLegislation, {
      municipality: '',
      scope: 'wien',
    });
    expect(result.isError).not.toBe(true);
    expect(searchLegislation).toHaveBeenCalledTimes(1);
    expect(searchLegislation.mock.calls[0]![0]).toEqual(omittedParams);
    expect(searchLegislation.mock.calls[0]![0]).toMatchObject({
      application: 'LrKons',
      state: 'wien',
    });
    expect(searchLegislation.mock.calls[0]![0]).not.toHaveProperty('municipality');
    expect(result.structuredContent).toEqual(omitted.structuredContent);
    expect(contentText(result)).toBe(contentText(omitted));

    searchLegislation.mockClear();
    const ws = await runToolContract(risSearchLegislation, {
      municipality: '   ',
      scope: 'wien',
    });
    expectArgumentRejection(ws, ['municipality: ', 'omit the field to leave it unfiltered']);
    expect(searchLegislation).not.toHaveBeenCalled();
  });

  it('combines "" with active filters, limit alias, folded state, and padded gazette_number', async () => {
    const first = await runToolContract(risSearchLegislation, {
      law_id: '10001597',
      limit: 10,
      query: '',
      title: '',
    } as never);
    expect(first.isError).not.toBe(true);
    expect(searchLegislation.mock.calls[0]![0]).toMatchObject({
      application: 'BrKons',
      lawId: '10001597',
      pageSize: 10,
    });
    expect(searchLegislation.mock.calls[0]![0]).not.toHaveProperty('query');
    expect(searchLegislation.mock.calls[0]![0]).not.toHaveProperty('title');

    searchLegislation.mockClear();
    const second = await runToolContract(risSearchLegislation, {
      gazette_number: ' 72/2016 ',
      municipality: '',
      scope: 'Niederösterreich',
    });
    expect(second.isError).not.toBe(true);
    expect(searchLegislation.mock.calls[0]![0]).toMatchObject({
      application: 'LrKons',
      gazetteNumber: '72/2016',
      state: 'niederoesterreich',
    });
    expect(searchLegislation.mock.calls[0]![0]).not.toHaveProperty('municipality');
  });

  it('sends none of the text filters when every one is omitted', async () => {
    const result = await runToolContract(risSearchLegislation, {});
    expect(result.isError).not.toBe(true);
    const params = searchLegislation.mock.calls[0]![0] as Record<string, unknown>;
    for (const [, , , key] of TEXT_FILTERS) expect(params).not.toHaveProperty(key);
    expect(params).toMatchObject({ application: 'BrKons' });
  });
});

describe('risSearchLegislation — a filter RIS drops fails, one it honors answers (#137)', () => {
  const PAGE = parseSearchResponse(fixture('search-brkons-multi.json'));

  /** Answer each search with `page` at the total `totalOf` gives the RIS parameters it builds. */
  const answer = (totalOf: TotalOf, page: RisSearchResult = PAGE) =>
    answerByTotal<LegislationSearchParams>(
      searchLegislation,
      buildLegislationRequest,
      page,
      totalOf,
    );

  it('rejects a dropped title by two totals over every version of the collection', async () => {
    const requests = answer((sent) => ('FassungVom' in sent ? 158_879 : 442_719));
    const err = await contractError(risSearchLegislation, {
      in_force_as_of: '2026-10-30',
      title: '!!!',
    });
    expect(requests).toEqual([
      { Applikation: 'BrKons', FassungVom: '2026-10-30', Titel: '!!!' },
      { Applikation: 'BrKons', ...PAGE_ONE },
      { Applikation: 'BrKons', ...PAGE_ONE, Titel: '!!!' },
    ]);
    expect(err).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: {
        reason: 'invalid_query',
        recovery: { hint: 'Change or drop title, as the message describes.' },
      },
    });
    expect(err.message).toBe(
      'title "!!!" excludes nothing: RIS returns 442719 documents of BrKons with it and 442719 without it. Omit title to search unfiltered.',
    );
    expectSharedBudget(searchLegislation);
  });

  it('answers title "§", which RIS honors', async () => {
    const requests = answer((sent) => (sent['Titel'] === '§' ? 2_134 : 442_719));
    const result = await runToolContract(risSearchLegislation, {
      include_all_versions: true,
      title: '§',
    });
    expect(requests).toHaveLength(3);
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ totalCount: 2_134 });
    expect(result.structuredContent).not.toHaveProperty('notice');
  });

  it.each([
    ['gazette_organ', { gazette_organ: '*' }, 'BrKons'],
    ['index', { index: '!!!', scope: 'wien' }, 'LrKons'],
    ['law_id', { law_id: '!!!' }, 'BrKons'],
    ['title', { municipality: 'Wien', scope: 'wien', title: '!!!' }, 'Gr'],
  ] as const)('checks %s alone and names it', async (field, input, application) => {
    const requests = answer(() => 500);
    const err = await contractError(risSearchLegislation, input);
    expect(requests).toHaveLength(3);
    expect(requests[1]).toEqual({ Applikation: application, ...PAGE_ONE });
    expect(err.message).toMatch(new RegExp(`^${field} ".+" excludes nothing: `, 'u'));
    expect(err.message).toContain(`of ${application} with it`);
    expect(err.data).toMatchObject({ reason: 'invalid_query' });
  });

  // The field also selects municipal law: without it the call searches the state's own law.
  it('answers municipality "*", which asks for every municipality of the state', async () => {
    const requests = answer(() => 159);
    const result = await runToolContract(risSearchLegislation, {
      in_force_as_of: '2026-10-30',
      municipality: '*',
      scope: 'wien',
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ totalCount: 159 });
    expect(result.structuredContent).not.toHaveProperty('notice');
    expect(requests).toEqual([
      { Applikation: 'Gr', Bundesland: 'Wien', FassungVom: '2026-10-30', Gemeinde: '*' },
    ]);
  });

  it('keeps municipality "*" in the probe of a symbol-only query', async () => {
    const requests = answer(() => 159);
    const err = await contractError(risSearchLegislation, {
      include_all_versions: true,
      municipality: '*',
      query: '!!!',
      scope: 'wien',
    });
    expect(err.message).toMatch(/^RIS dropped query "!!!": .+ Omit query to search unfiltered\.$/u);
    expect(requests.map(({ Gemeinde }) => Gemeinde)).toEqual(['*', '*']);
  });

  it('checks on RIS’s own total where the state is filtered locally', async () => {
    // Every hit is Steiermark's, so the page for Oberösterreich is empty and its total 0.
    const requests = answer(() => 19_337, grEnvelope([LIVE_GR_GRAZ_REF], 19_337, 1, 20));
    const err = await contractError(risSearchLegislation, {
      municipality: 'L*',
      scope: 'oberoesterreich',
      title: '!!!',
    });
    expect(requests).toHaveLength(3);
    expect(err.message).toMatch(/^title "!!!" excludes nothing: /u);
  });

  it('probes an English-translation query with NOT, and a German one with NICHT', async () => {
    const requests = answer(() => 137);
    const err = await contractError(risSearchLegislation, { language: 'english', query: '!!!' });
    expect(err.message).toMatch(/^RIS dropped query "!!!": /u);
    await contractError(risSearchLegislation, { include_all_versions: true, query: '!!!' });
    expect(requests).toEqual([
      { Applikation: 'Erv', SearchTerms: '!!!' },
      { Applikation: 'Erv', SearchTerms: '(!!!) NOT (!!!)', ...PAGE_ONE },
      { Applikation: 'BrKons', Suchworte: '!!!' },
      { Applikation: 'BrKons', Suchworte: '(!!!) NICHT (!!!)', ...PAGE_ONE },
    ]);
  });

  it('answers with the notice last when the check fails', async () => {
    searchLegislation
      .mockResolvedValueOnce(PAGE)
      .mockRejectedValue(serviceUnavailable('RIS returned an HTML error page.', {}));
    const result = await runToolContract(risSearchLegislation, { page_size: 5, title: '!!!' });
    expectUnansweredCheck(result, 'title', PAGE.hits.length);
  });
});

describe('risSearchLegislation — record mapping and format() parity', () => {
  it('parses CELEX references into celex_references, rendered in format()', async () => {
    searchLegislation.mockResolvedValue(parseSearchResponse(fixture('search-brkons-celex.json')));
    const ctx = createMockContext({ errors: risSearchLegislation.errors });
    const input = risSearchLegislation.input.parse({ query: 'Datenschutzgesetz' });
    const result = await risSearchLegislation.handler(input, ctx);
    const record = result.results[0]!;
    expect(record.celex_references).toEqual(
      expect.arrayContaining(['395L0046', '32009L0133', '32010L0024', '32016L0680']),
    );
    const text = (risSearchLegislation.format!(result)[0] as { type: 'text'; text: string }).text;
    expect(text).toContain('**CELEX:**');
    for (const celex of record.celex_references) expect(text).toContain(celex);
  });

  it('carries the consolidated federal abbreviation on both surfaces (#51)', async () => {
    searchLegislation.mockResolvedValue(parseSearchResponse(fixture('search-brkons-celex.json')));
    const result = await runToolContract(risSearchLegislation, {
      scope: 'federal',
      title: 'Datenschutzgesetz',
    });
    expect(result.isError).not.toBe(true);
    const [record] = (result.structuredContent as { results: LegislationRecord[] }).results;
    expect(record).toMatchObject({ document_number: 'NOR40262691', abbreviation: 'DSG' });
    expect(contentText(result)).toContain('**Abbreviation:** DSG');
  });

  it('carries the trimmed state abbreviation on both surfaces, absent where RIS sends none (#51)', async () => {
    searchLegislation.mockResolvedValue(
      parseSearchResponse(fixture('search-lrkons-abkuerzung.json')),
    );
    const result = await runToolContract(risSearchLegislation, {
      scope: 'wien',
      title: 'BO für Wien',
    });
    expect(result.isError).not.toBe(true);
    const { results } = result.structuredContent as { results: LegislationRecord[] };
    expect(results.map((r) => r.application)).toEqual(Array(4).fill('LrKons'));
    expect(results.map((r) => r.abbreviation)).toEqual([
      'BO für Wien',
      'BO für Wien',
      'ALHVO 2022',
      undefined,
    ]);
    expect(results[3]).not.toHaveProperty('abbreviation');
    const blocks = contentText(result)
      .split('\n\n')
      .filter((block) => block.startsWith('## '));
    expect(blocks).toHaveLength(4);
    expect(blocks[0]).toContain('**Abbreviation:** BO für Wien');
    expect(blocks[2]).toContain('**Abbreviation:** ALHVO 2022 |');
    expect(blocks[3]).not.toContain('**Abbreviation:**');
  });

  it('carries federal keywords (Schlagworte) on both surfaces (#63)', async () => {
    searchLegislation.mockResolvedValue(parseSearchResponse(fixture('search-brkons-celex.json')));
    const result = await runToolContract(risSearchLegislation, { title: 'Datenschutzgesetz' });
    expect(result.isError).not.toBe(true);
    const [record] = (result.structuredContent as { results: LegislationRecord[] }).results;
    expect(record!.keywords).toMatch(/^e-rk3, Inh, Gewinnabsicht, /u);
    expect(record!.keywords).toContain(
      'Informationsfreiheits-Anpassungsgesetz (BGBl. I Nr. 50/2025)',
    );
    // RIS's <br/> between keyword groups no longer breaks the line: the whole list stays on it.
    const keywordsLine = contentText(result)
      .split('\n')
      .find((line) => line.startsWith('**Keywords:** '));
    expect(keywordsLine).toBe(`**Keywords:** ${record!.keywords}`);
  });

  it('carries state keywords on both surfaces, absent where RIS sends none (#63)', async () => {
    searchLegislation.mockResolvedValue(
      parseSearchResponse(fixture('search-lrkons-abkuerzung.json')),
    );
    const result = await runToolContract(risSearchLegislation, { scope: 'wien' });
    expect(result.isError).not.toBe(true);
    const { results } = result.structuredContent as { results: LegislationRecord[] };
    expect(results[0]!.keywords).toMatch(/^Bauordnung, Bau, Stadtentwicklung,/u);
    expect(results[1]).not.toHaveProperty('keywords');
    expect(results[2]).not.toHaveProperty('keywords');
    expect(results[3]!.keywords).toMatch(/^Pensionsordnung, /u);
    const blocks = contentText(result)
      .split('\n\n')
      .filter((block) => block.startsWith('## '));
    expect(blocks[0]).toContain(`**Keywords:** ${results[0]!.keywords}`);
    expect(blocks[1]).not.toContain('**Keywords:**');
    expect(blocks[2]).not.toContain('**Keywords:**');
    expect(blocks[3]).toContain(`**Keywords:** ${results[3]!.keywords}`);
  });

  it('leaves keywords absent on an English translation (#63)', async () => {
    searchLegislation.mockResolvedValue(
      parseSearchResponse(fixture('search-erv-translations.json')),
    );
    const result = await runToolContract(risSearchLegislation, { language: 'english' });
    const { results } = result.structuredContent as { results: LegislationRecord[] };
    for (const record of results) expect(record).not.toHaveProperty('keywords');
    expect(contentText(result)).not.toContain('**Keywords:**');
  });

  it('surfaces English-translation provenance on both surfaces (#22)', async () => {
    // An Erv record carries no in_force_from, no promulgation, and no eli, so without this
    // the returned document could not say which German version it renders or how stale it is.
    searchLegislation.mockResolvedValue(
      parseSearchResponse(fixture('search-erv-translations.json')),
    );
    const ctx = createMockContext({ errors: risSearchLegislation.errors });
    const input = risSearchLegislation.input.parse({ language: 'english', query: 'penal' });
    const result = await risSearchLegislation.handler(input, ctx);
    const record = result.results[0]!;
    expect(record.application).toBe('Erv');
    expect(record.translation).toEqual({
      author: 'Federal Chancellery',
      source:
        'Original version: Federal Law Gazette No. 52/1991\nas amended by: Federal Law Gazette I No. 50/2025\ndate of the version: 1 November 2025',
    });

    const text = (risSearchLegislation.format!(result)[0] as { type: 'text'; text: string }).text;
    expect(text).toContain('**Translation of:** Original version: Federal Law Gazette No. 52/1991');
    expect(text).toContain('date of the version: 1 November 2025');
    expect(text).toContain('**Translated by:** Federal Chancellery');
    // The second record's author names the amending body too — rendered whole, markup gone.
    expect(text).toContain('amendment: Federal Chancellery');
    expect(text).not.toContain('<br');
  });

  it('leaves translation absent for the German corpus', async () => {
    searchLegislation.mockResolvedValue(parseSearchResponse(fixture('search-brkons-multi.json')));
    const ctx = createMockContext({ errors: risSearchLegislation.errors });
    const input = risSearchLegislation.input.parse({ query: 'Bundesstraßengesetz' });
    const result = await risSearchLegislation.handler(input, ctx);
    for (const record of result.results) expect(record.translation).toBeUndefined();
  });

  it('renders every populated identity field for a multi-hit result', async () => {
    searchLegislation.mockResolvedValue(parseSearchResponse(fixture('search-brkons-multi.json')));
    const ctx = createMockContext({ errors: risSearchLegislation.errors });
    const input = risSearchLegislation.input.parse({ query: 'Bundesstraßengesetz' });
    const result = await risSearchLegislation.handler(input, ctx);
    expect(result.results).toHaveLength(3);
    const text = (risSearchLegislation.format!(result)[0] as { type: 'text'; text: string }).text;
    for (const record of result.results) {
      expect(text).toContain(record.document_number);
      expect(text).toContain(record.application);
      if (record.law_id !== undefined) expect(text).toContain(record.law_id);
      if (record.section_label !== undefined) expect(text).toContain(record.section_label);
      if (record.eli !== undefined) expect(text).toContain(record.eli);
      if (record.in_force_from !== undefined) expect(text).toContain(record.in_force_from);
      if (record.promulgation !== undefined) expect(text).toContain(record.promulgation);
      for (const idx of record.indexes) expect(text).toContain(idx);
      for (const celex of record.celex_references) expect(text).toContain(celex);
    }
  });
});

describe('risSearchLegislation — original and latest-change gazette cites (#109)', () => {
  /** Run one call over the wire; return the parsed records by id and each id's text block. */
  async function callWire(page: unknown, input: Record<string, unknown>) {
    searchLegislation.mockResolvedValue(page);
    const result = await runToolContract(risSearchLegislation, input as never);
    expect(result.isError).not.toBe(true);
    const { results } = risSearchLegislation.output.parse(result.structuredContent);
    const text = contentText(result);
    const blockFor = (documentNumber: string) =>
      text.split('\n\n').find((block) => block.includes(`**Document:** ${documentNumber}`)) ?? '';
    return { blockFor, byId: new Map(results.map((r) => [r.document_number, r])), results, text };
  }
  const page = (name: string) => parseSearchResponse(fixture(name));
  const NEW_FIELDS = ['original_gazette', 'latest_change_gazette', 'latest_change_relation'];

  it('carries the DSG § 0 cites on both surfaces', async () => {
    const { blockFor, byId } = await callWire(page('search-brkons-celex.json'), {
      title: 'Datenschutzgesetz',
    });
    expect(byId.get('NOR40262691')).toMatchObject({
      latest_change_gazette: 'BGBl. I Nr. 70/2024',
      latest_change_relation: 'zuletzt geändert durch',
      original_gazette: 'BGBl. I Nr. 165/1999',
      promulgation: 'BGBl. I Nr. 165/1999 zuletzt geändert durch BGBl. I Nr. 70/2024',
    });
    expect(blockFor('NOR40262691')).toContain('\n**Original gazette:** BGBl. I Nr. 165/1999\n');
    expect(blockFor('NOR40262691')).toContain(
      '\n**Latest change:** zuletzt geändert durch BGBl. I Nr. 70/2024\n',
    );
  });

  it("keeps each state organ in RIS's spelling, and adds nothing where RIS records no change", async () => {
    const { blockFor, byId } = await callWire(page('search-lrkons-abkuerzung.json'), {
      scope: 'wien',
    });
    expect(byId.get('LWI40016426')).toMatchObject({
      latest_change_gazette: 'LGBl. Nr. 37/2023',
      original_gazette: 'LGBl. Nr. 11/1930',
    });
    expect(byId.get('LSB40028116')).toMatchObject({
      latest_change_gazette: 'LGBl Nr 42/2024',
      latest_change_relation: 'zuletzt geändert durch',
      original_gazette: 'LGBl Nr 27/2022',
    });
    expect(blockFor('LSB40028116')).toContain('**Original gazette:** LGBl Nr 27/2022');
    expect(blockFor('LSB40028116')).toContain(
      '**Latest change:** zuletzt geändert durch LGBl Nr 42/2024',
    );
    const unchanged = byId.get('LWI40000588')!;
    expect(unchanged.original_gazette).toBe('LGBl. Nr. 49/2009');
    expect(unchanged).not.toHaveProperty('latest_change_gazette');
    expect(unchanged).not.toHaveProperty('latest_change_relation');
    expect(blockFor('LWI40000588')).not.toContain('**Latest change:**');
  });

  it('reads RIS’s "Undefined" relation as absent, never defaulting a latest change', async () => {
    const { blockFor, byId } = await callWire(page('search-brkons-bvwgg-section-1.json'), {
      title: 'BVwGG',
    });
    const record = byId.get('NOR40146336')!;
    expect(record.original_gazette).toBe('BGBl. I Nr. 10/2013');
    expect(record).not.toHaveProperty('latest_change_gazette');
    expect(record).not.toHaveProperty('latest_change_relation');
    expect(blockFor('NOR40146336')).toContain('**Original gazette:** BGBl. I Nr. 10/2013');
    expect(blockFor('NOR40146336')).not.toContain('**Latest change:**');
    expect(blockFor('NOR40146336')).not.toContain('Undefined');
  });

  it('renders a latest-change gazette and relation each on its own', async () => {
    const [hit] = page('search-brkons-celex.json').hits;
    const md = hit!.metadata as RisBundesrechtMetadata;
    const { blockFor, byId } = await callWire(
      {
        hits: [
          {
            ...hit!,
            documentNumber: 'NOR_GAZETTE_ONLY',
            metadata: { ...md, latestChangeRelation: undefined },
          },
          {
            ...hit!,
            documentNumber: 'NOR_RELATION_ONLY',
            metadata: { ...md, latestChangeGazette: undefined },
          },
        ],
        page: 1,
        pageSize: 20,
        total: 2,
      },
      { title: 'Datenschutzgesetz' },
    );
    expect(byId.get('NOR_GAZETTE_ONLY')).not.toHaveProperty('latest_change_relation');
    expect(blockFor('NOR_GAZETTE_ONLY')).toContain('\n**Latest change:** BGBl. I Nr. 70/2024\n');
    expect(byId.get('NOR_RELATION_ONLY')).not.toHaveProperty('latest_change_gazette');
    expect(blockFor('NOR_RELATION_ONLY')).toContain(
      '\n**Latest change:** zuletzt geändert durch\n',
    );
  });

  it.each([
    ['an English translation (Erv)', 'search-erv-translations.json', { language: 'english' }],
    ['a municipal norm (Gr)', 'search-gra.json', { scope: 'steiermark', municipality: 'Graz' }],
  ] as const)('gives %s none of the three fields', async (_label, name, input) => {
    const { results, text } = await callWire(page(name), input);
    expect(results.length).toBeGreaterThan(0);
    for (const record of results) {
      for (const field of NEW_FIELDS) expect(record).not.toHaveProperty(field);
    }
    expect(text).not.toContain('**Original gazette:**');
    expect(text).not.toContain('**Latest change:**');
  });

  it('describes what ris_lookup_citation does with each cite, the state limit included', () => {
    const { shape } = risSearchLegislation.output.shape.results.element;
    for (const field of ['original_gazette', 'latest_change_gazette'] as const) {
      expect(shape[field].description).toContain('ris_lookup_citation');
      expect(shape[field].description).toMatch(/LGBl\. cite needs state/u);
    }
  });
});

describe('risSearchLegislation — in-force line (#69)', () => {
  async function versions() {
    searchLegislation.mockResolvedValue(
      parseSearchResponse(fixture('search-brkons-estg-section-2.json')),
    );
    const result = await runToolContract(risSearchLegislation, {
      include_all_versions: true,
      title: 'EStG',
    });
    expect(result.isError).not.toBe(true);
    const { results } = risSearchLegislation.output.parse(result.structuredContent);
    const text = contentText(result);
    const blockFor = (documentNumber: string) =>
      text.split('\n\n').find((block) => block.includes(`**Document:** ${documentNumber}`)) ?? '';
    return { blockFor, byId: new Map(results.map((r) => [r.document_number, r])), text };
  }

  it('renders a version with no end date as "→ no end date", never as still in force', async () => {
    const { blockFor, byId, text } = await versions();
    expect(byId.get('NOR40261333')!.in_force_from).toBe('2024-01-01');
    expect(byId.get('NOR40261333')).not.toHaveProperty('in_force_until');
    expect(blockFor('NOR40261333')).toContain('\n**In force:** 2024-01-01 → no end date\n');
    expect(text).not.toMatch(/still in force/iu);
  });

  it('keeps the from → until line of a version with an end date (regression)', async () => {
    const { blockFor, byId } = await versions();
    expect(byId.get('NOR40246516')).toMatchObject({
      in_force_from: '2022-07-29',
      in_force_until: '2026-12-31',
    });
    expect(blockFor('NOR40246516')).toContain('\n**In force:** 2022-07-29 → 2026-12-31\n');
  });

  it('describes in_force_until by the in-force rule, not as "absent while in force"', () => {
    const field = risSearchLegislation.output.shape.results.element.shape.in_force_until;
    expect(field.description).not.toMatch(/absent while in force|still in force/iu);
    expect(field.description).toContain(
      'in force on date D when in_force_from ≤ D and in_force_until is absent or ≥ D',
    );
    expect(field.description).toContain('9000-01-01');
  });
});

// The fold itself is swept across every state parameter in _shared.test.ts; this pins that the
// folded code is what reaches the request on the wire path.
describe('risSearchLegislation — state names in scope (#58)', () => {
  it.each([
    ['Wien', 'wien'],
    ['niederösterreich', 'niederoesterreich'],
    ['Upper Austria', 'oberoesterreich'],
  ])('searches the state named %j as scope: %s', async (scope, code) => {
    searchLegislation.mockResolvedValue(parseSearchResponse(fixture('search-zero-hits.json')));
    const result = await runToolContract(risSearchLegislation, { scope, title: 'Bauordnung' });
    expect(result.isError).not.toBe(true);
    expect(searchLegislation.mock.calls[0]?.[0]).toMatchObject({
      application: 'LrKons',
      state: code,
    });
  });
});

describe('risSearchLegislation — content[] reads back RIS text verbatim (#79)', () => {
  it('reads back every hostile-shaped field of federal, state, municipal, and translation records', async () => {
    const page = parseSearchResponse(fixture('search-brkons-multi.json'));
    const pick = (name: string) => (parseSearchResponse(fixture(name)) as RisSearchResult).hits[0]!;
    const [federal] = page.hits;
    const hits = [
      {
        ...hostileHit(federal!, 0, { title: HOSTILE_TEXT.multiLineTitle }),
        documentNumber: `~~${federal!.documentNumber}~~`,
      },
      hostileHit(pick('search-lrkons-abkuerzung.json'), 1, { title: HOSTILE_TEXT.listOpener }),
      hostileHit(pick('search-gra.json'), 2, { municipality: HOSTILE_TEXT.inline }),
      hostileHit(pick('search-erv-translations.json'), 3, {
        source: HOSTILE_TEXT.blockMarkers,
        title: undefined,
      }),
    ];
    searchLegislation.mockResolvedValue({ ...page, hits });
    const result = await runToolContract(risSearchLegislation, { query: 'Gesetz' });
    expect(result.isError).not.toBe(true);
    const { results } = risSearchLegislation.output.parse(result.structuredContent);
    // structuredContent relays the RIS strings as written.
    expect(results[0]).toMatchObject({
      document_number: `~~${federal!.documentNumber}~~`,
      title: HOSTILE_TEXT.multiLineTitle,
    });
    expect(results[2]!.municipality).toBe(HOSTILE_TEXT.inline);
    expect(results[3]!.translation?.source).toBe(HOSTILE_TEXT.blockMarkers);
    expect(results[0]!.law_url).toMatch(WEB_URL);
    expect(results[0]!.eli).toMatch(WEB_URL);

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
    expect(readCommonMark(blocks[0]!)).toContain(`⟨strong⟩ELI:⟨/strong⟩ ⟨a⟩${results[0]!.eli}⟨/a⟩`);
    expect(readCommonMark(blocks[3]!)).not.toContain('Title:');
    expect(readCommonMark(blocks[3]!)).toContain(
      `⟨strong⟩Translation of:⟨/strong⟩ ${HOSTILE_TEXT.blockMarkers}\n`,
    );
  });

  it('keeps a consolidated title’s StF line out of the heading and reads it back', async () => {
    searchLegislation.mockResolvedValue(parseSearchResponse(fixture('search-brkons-celex.json')));
    const result = await runToolContract(risSearchLegislation, { title: 'Datenschutzgesetz' });
    expect(result.isError).not.toBe(true);
    const { results } = risSearchLegislation.output.parse(result.structuredContent);
    expect(results[0]!.title).toMatch(/\nStF: BGBl\. I Nr\. 165\/1999/u);
    const [block] = expectReadBack(result, results);
    expect(readCommonMark(block!)).toMatch(
      /^⟨heading_open⟩\n\nNOR40262691\n\n⟨heading_close⟩\n\n⟨strong⟩Title:⟨\/strong⟩ /u,
    );
    expect(readCommonMark(block!)).toContain(`⟨strong⟩Title:⟨/strong⟩ ${results[0]!.title}\n`);
  });
});

// Live RIS Gr document references captured 2026-12-06 (FassungVom=2026-12-06, no Bundesland param).
const LIVE_GR_LINZ_REF = {
  Data: {
    Metadaten: {
      Technisch: {
        ID: 'GEMRE_OB_40101_0002853_2010',
        Applikation: 'Gr',
        Organ: 'Linz',
      },
      Allgemein: {
        Geaendert: '2017-07-10',
        DokumentUrl:
          'https://ogd.ris.bka.gv.at/Dokument.wxe?Abfrage=Gemeinderecht&Dokumentnummer=GEMRE_OB_40101_0002853_2010',
      },
      Gemeinden: {
        Kurztitel: 'Karl-Kautsky-Weg, Anrainerpflichten',
        Titel: 'Karl-Kautsky-Weg (Bereich Rückseite Commendastraße 4-12), Pflichten der Anrainer',
        Bundesland: 'Oberösterreich',
        Gemeinde: 'Linz',
        Typ: 'Verordnung',
        Geschaeftszahl: { item: '0002853/2010' },
        Gr: {
          Inkrafttretensdatum: '2010-03-23',
          Indizes: {
            item: [
              '0 Vertretungskörper und allgemeine Verwaltung',
              '6 Straßen- und Wasserbau, Verkehr',
            ],
          },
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
              DataType: 'Html',
              Url: 'https://ogd.ris.bka.gv.at/Dokumente/Gemeinderecht/GEMRE_OB_40101_0002853_2010/GEMRE_OB_40101_0002853_2010.html',
            },
          ],
        },
      },
    },
  },
};

const LIVE_GR_FUSSACH_REF = {
  Data: {
    Metadaten: {
      Technisch: {
        ID: 'GEMRE_VO_80213_1_2023',
        Applikation: 'Gr',
        Organ: 'Fußach',
      },
      Allgemein: {
        Geaendert: '2023-11-06',
        DokumentUrl:
          'https://ogd.ris.bka.gv.at/Dokument.wxe?Abfrage=Gemeinderecht&Dokumentnummer=GEMRE_VO_80213_1_2023',
      },
      Gemeinden: {
        Kurztitel: 'Änderung der Marktordnung',
        Titel:
          'Verordnung des Gemeindevorstandes der Gemeinde Fußach über eine Änderung der Marktordnung',
        Bundesland: 'Vorarlberg',
        Gemeinde: 'Fußach',
        Typ: 'Verordnung',
        Geschaeftszahl: { item: '1/2023' },
        Gr: {
          Inkrafttretensdatum: '2023-11-06',
          Indizes: { item: '1 Öffentliche Ordnung und Sicherheit' },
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
              DataType: 'Html',
              Url: 'https://ogd.ris.bka.gv.at/Dokumente/Gemeinderecht/GEMRE_VO_80213_1_2023/GEMRE_VO_80213_1_2023.html',
            },
          ],
        },
      },
    },
  },
};

const LIVE_GR_GRAZ_REF = {
  Data: {
    Metadaten: {
      Technisch: {
        ID: 'GEMRE_ST_60101_A_14_070647_2021_0014',
        Applikation: 'Gr',
        Organ: 'Graz',
      },
      Allgemein: {
        Geaendert: '2022-10-10',
        DokumentUrl:
          'https://ogd.ris.bka.gv.at/Dokument.wxe?Abfrage=Gemeinderecht&Dokumentnummer=GEMRE_ST_60101_A_14_070647_2021_0014',
      },
      Gemeinden: {
        Kurztitel:
          '05.43.0 Bebauungsplan Stadlgasse – Lagergasse – Hermann-Bahr-Gasse – Rankengasse',
        Titel: '05.43.0 Bebauungsplan Stadlgasse – Lagergasse – Hermann-Bahr-Gasse – Rankengasse',
        Bundesland: 'Steiermark',
        Gemeinde: 'Graz',
        Typ: 'Verordnung',
        Geschaeftszahl: { item: 'A 14- 070647/2021/0014' },
        Gr: {
          Inkrafttretensdatum: '2022-10-06',
          Indizes: { item: '0 Vertretungskörper und allgemeine Verwaltung' },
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
              DataType: 'Html',
              Url: 'https://ogd.ris.bka.gv.at/Dokumente/Gemeinderecht/GEMRE_ST_60101_A_14_070647_2021_0014/GEMRE_ST_60101_A_14_070647_2021_0014.html',
            },
          ],
        },
      },
    },
  },
};

function grEnvelope(refs: readonly unknown[], total: number, page = 1, pageSize = 20) {
  return parseSearchResponse({
    OgdSearchResult: {
      OgdDocumentResults: {
        Hits: {
          '@pageNumber': String(page),
          '@pageSize': String(pageSize),
          '#text': String(total),
        },
        OgdDocumentReference: refs.length === 1 ? refs[0] : [...refs],
      },
    },
  });
}

describe('risSearchLegislation — municipal-law (Gr) state handling (#123)', () => {
  it.each([
    ['tirol', 'Innsbruck'],
    ['burgenland', 'Eisenstadt'],
  ] as const)(
    'answers %s municipal search locally with 0 RIS calls and seven-state coverage notice',
    async (scope, municipality) => {
      const result = await runToolContract(risSearchLegislation, { municipality, scope });
      expect(result.isError).not.toBe(true);
      expect(searchLegislation).not.toHaveBeenCalled();
      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured).toMatchObject({ page: 1, pageSize: 20, results: [], totalCount: 0 });
      expect(structured.notice).toMatch(/7 Bundesländer|seven Bundesländer/iu);
      expect(structured.notice).toContain('Burgenland');
      expect(structured.notice).toContain('Tirol');
      expect(contentText(result)).toContain(`> ${structured.notice as string}`);
    },
  );

  it('still rejects scope_filter_mismatch before the Burgenland/Tirol local answer', async () => {
    const err = await contractError(risSearchLegislation, {
      law_id: '10001597',
      municipality: 'Innsbruck',
      scope: 'tirol',
    });
    expect(err.data).toMatchObject({ reason: 'scope_filter_mismatch' });
    expect(searchLegislation).not.toHaveBeenCalled();
  });

  it('returns matching Oberösterreich hits with exact totalCount and no cross-state notice', async () => {
    searchLegislation.mockResolvedValue(grEnvelope([LIVE_GR_LINZ_REF], 76, 1, 20));
    const result = await runToolContract(risSearchLegislation, {
      municipality: 'Linz',
      scope: 'oberoesterreich',
    });
    expect(result.isError).not.toBe(true);
    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured).toMatchObject({ page: 1, pageSize: 20, totalCount: 76, truncated: true });
    expect(structured).not.toHaveProperty('notice');
    const { results } = risSearchLegislation.output.parse(structured);
    expect(results).toHaveLength(1);
    expect(results[0]!.document_number).toBe('GEMRE_OB_40101_0002853_2010');
    expect(contentText(result)).toContain('GEMRE_OB_40101_0002853_2010');
  });

  it('returns matching Vorarlberg hits with exact totalCount and no cross-state notice', async () => {
    searchLegislation.mockResolvedValue(grEnvelope([LIVE_GR_FUSSACH_REF], 1, 1, 20));
    const result = await runToolContract(risSearchLegislation, {
      municipality: 'Fußach',
      scope: 'vorarlberg',
    });
    expect(result.isError).not.toBe(true);
    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured).toMatchObject({ page: 1, pageSize: 20, totalCount: 1 });
    expect(structured).not.toHaveProperty('truncated');
    expect(structured).not.toHaveProperty('notice');
    const { results } = risSearchLegislation.output.parse(structured);
    expect(results[0]!.document_number).toBe('GEMRE_VO_80213_1_2023');
    expect(contentText(result)).toContain('GEMRE_VO_80213_1_2023');
  });

  it('drops Steiermark hits for oberoesterreich + Graz, reporting totalCount 0 and naming steiermark', async () => {
    searchLegislation.mockResolvedValue(grEnvelope([LIVE_GR_GRAZ_REF], 1011, 1, 20));
    const result = await runToolContract(risSearchLegislation, {
      municipality: 'Graz',
      scope: 'oberoesterreich',
    });
    expect(result.isError).not.toBe(true);
    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured).toMatchObject({ page: 1, pageSize: 20, results: [], totalCount: 0 });
    expect(structured).not.toHaveProperty('truncated');
    const notice = structured.notice as string;
    expect(notice).toContain('steiermark');
    expect(notice).not.toContain('Graz');
    expect(contentText(result)).toContain(`> ${notice}`);
  });

  it('keeps totalCount and emits a filtered-page notice on a mixed wildcard page', async () => {
    searchLegislation.mockResolvedValue(
      grEnvelope([LIVE_GR_LINZ_REF, LIVE_GR_GRAZ_REF], 50, 1, 20),
    );
    const result = await runToolContract(risSearchLegislation, {
      municipality: 'L*',
      scope: 'oberoesterreich',
    });
    expect(result.isError).not.toBe(true);
    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured).toMatchObject({ page: 1, pageSize: 20, totalCount: 50, truncated: true });
    const { results } = risSearchLegislation.output.parse(structured);
    expect(results.map((r) => r.document_number)).toEqual(['GEMRE_OB_40101_0002853_2010']);
    const notice = structured.notice as string;
    expect(notice).toContain('steiermark');
    expect(notice).toContain('totalCount');
    expect(notice).not.toContain('L*');
    expect(contentText(result)).toContain(`> ${notice}`);
  });

  it('falls back to GEMRE_<eliCode>_ when metadata.state is absent and drops unverifiable hits', async () => {
    const linzNoState = structuredClone(LIVE_GR_LINZ_REF);
    delete (linzNoState.Data.Metadaten.Gemeinden as { Bundesland?: string }).Bundesland;
    const unknownState = structuredClone(LIVE_GR_GRAZ_REF);
    delete (unknownState.Data.Metadaten.Gemeinden as { Bundesland?: string }).Bundesland;
    unknownState.Data.Metadaten.Technisch.ID = 'GEMRE_XX_99999_1_2025';
    searchLegislation.mockResolvedValue(grEnvelope([linzNoState, unknownState], 2, 1, 20));
    const result = await runToolContract(risSearchLegislation, {
      municipality: 'Linz*',
      scope: 'oberoesterreich',
    });
    expect(result.isError).not.toBe(true);
    const structured = result.structuredContent as Record<string, unknown>;
    const { results } = risSearchLegislation.output.parse(structured);
    expect(results.map((r) => r.document_number)).toEqual(['GEMRE_OB_40101_0002853_2010']);
    expect(structured).not.toHaveProperty('truncated');
    expect(structured.notice).toContain('totalCount');
  });

  it('reports totalCount 0 on an emptied single-page wildcard, and keeps totalCount on a multi-page emptied wildcard', async () => {
    searchLegislation.mockResolvedValue(grEnvelope([LIVE_GR_GRAZ_REF], 1, 1, 20));
    const singlePage = await runToolContract(risSearchLegislation, {
      municipality: 'Gr*',
      scope: 'oberoesterreich',
    });
    expect(singlePage.isError).not.toBe(true);
    expect(singlePage.structuredContent).toMatchObject({ results: [], totalCount: 0 });
    expect(singlePage.structuredContent).not.toHaveProperty('truncated');
    expect((singlePage.structuredContent as Record<string, unknown>).notice).toContain(
      'steiermark',
    );

    searchLegislation.mockResolvedValue(grEnvelope([LIVE_GR_GRAZ_REF], 50, 1, 20));
    const multiPage = await runToolContract(risSearchLegislation, {
      municipality: 'Gr*',
      scope: 'oberoesterreich',
    });
    expect(multiPage.isError).not.toBe(true);
    expect(multiPage.structuredContent).toMatchObject({
      results: [],
      totalCount: 50,
      truncated: true,
    });
    expect((multiPage.structuredContent as Record<string, unknown>).notice).toContain('totalCount');
  });

  it('keeps totalCount and truncated when page > 1 of an exact municipality name is emptied by cross-state filtering', async () => {
    searchLegislation.mockResolvedValue(grEnvelope([LIVE_GR_GRAZ_REF], 55, 2, 20));
    const result = await runToolContract(risSearchLegislation, {
      municipality: 'Neukirchen',
      page: 2,
      scope: 'oberoesterreich',
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      page: 2,
      pageSize: 20,
      results: [],
      totalCount: 55,
      truncated: true,
    });
    const notice = (result.structuredContent as Record<string, unknown>).notice as string;
    expect(notice).toContain('steiermark');
    expect(notice).toContain('totalCount (55)');
    expect(notice).not.toContain('0 documents matched');
  });

  it('describes 7-Bundesländer municipal coverage across tool and municipality descriptions', () => {
    expect(risSearchLegislation.description).toContain('7 Bundesländer');
    expect(risSearchLegislation.description).not.toContain('6 Bundesländer');
    const muniDesc = risSearchLegislation.input.shape.municipality.description ?? '';
    expect(muniDesc).toContain('7 Bundesländer');
    expect(muniDesc).not.toContain('Vorarlberg');
  });
});

describe('risSearchLegislation — prefixed section_from/section_to folding (#125)', () => {
  beforeEach(() => {
    searchLegislation.mockResolvedValue(
      parseSearchResponse(fixture('search-brkons-dsg-section-6.json')),
    );
  });

  it.each([
    ['§ 6', '6', 'Paragraph'],
    ['§6', '6', 'Paragraph'],
    ['§§ 6', '6', 'Paragraph'],
    ['Paragraph 6', '6', 'Paragraph'],
    ['paragraph 6', '6', 'Paragraph'],
    ['§ 1a', '1a', 'Paragraph'],
    [' § 6 ', '6', 'Paragraph'],
    ['Art 10', '10', 'Artikel'],
    ['Art. 10', '10', 'Artikel'],
    ['Art.10', '10', 'Artikel'],
    ['ARTIKEL 10', '10', 'Artikel'],
    ['Art. IV', '4', 'Artikel'],
    ['Anl. 1', '1', 'Anlage'],
    ['Anl 1', '1', 'Anlage'],
    ['Anlage 1', '1', 'Anlage'],
    ['Anlage II', 'II', 'Anlage'],
  ] as const)(
    'strips %j to %j and infers section_type %s when unset',
    async (raw, stripped, inferredType) => {
      const result = await runToolContract(risSearchLegislation, {
        section_from: raw,
        section_to: raw,
        title: 'DSG',
      });
      expect(result.isError).not.toBe(true);
      expect(searchLegislation.mock.calls[0]![0]).toMatchObject({
        sectionFrom: stripped,
        sectionTo: stripped,
        sectionType: inferredType,
      });
      const notice = (result.structuredContent as Record<string, unknown>).notice as string;
      expect(notice).toContain(`"${stripped}"`);
      expect(notice).toContain(inferredType);
      expect(notice).not.toContain(raw.trim());
      expect(contentText(result)).toContain(`> ${notice}`);
    },
  );

  it('never overrides an explicit section_type', async () => {
    const result = await runToolContract(risSearchLegislation, {
      section_from: 'Art. 10',
      section_type: 'Alle',
      title: 'B-VG',
    });
    expect(result.isError).not.toBe(true);
    expect(searchLegislation.mock.calls[0]![0]).toMatchObject({
      sectionFrom: '10',
      sectionType: 'Alle',
    });
    const notice = (result.structuredContent as Record<string, unknown>).notice as string;
    expect(notice).toContain('"10"');
    expect(notice).not.toContain('Artikel');
  });

  it('infers section_type when one bound is prefixed and the other is bare or omitted', async () => {
    const mixedBare = await runToolContract(risSearchLegislation, {
      section_from: 'Art. 10',
      section_to: '12',
      title: 'B-VG',
    });
    expect(mixedBare.isError).not.toBe(true);
    expect(searchLegislation.mock.calls[0]![0]).toMatchObject({
      sectionFrom: '10',
      sectionTo: '12',
      sectionType: 'Artikel',
    });
    const mixedNotice = (mixedBare.structuredContent as Record<string, unknown>).notice as string;
    expect(mixedNotice).toContain('section_from "10"');
    expect(mixedNotice).not.toContain('section_to');
    expect(mixedNotice).toContain('Artikel');

    const toOnly = await runToolContract(risSearchLegislation, {
      section_to: 'Anlage 2',
      title: 'B-VG',
    });
    expect(toOnly.isError).not.toBe(true);
    expect(searchLegislation.mock.calls[1]![0]).toMatchObject({
      sectionTo: '2',
      sectionType: 'Anlage',
    });
    expect((toOnly.structuredContent as Record<string, unknown>).notice).toContain(
      'section_to "2"',
    );
  });

  it('keeps default Paragraph and notes disagreement when prefixes conflict with section_type unset', async () => {
    const result = await runToolContract(risSearchLegislation, {
      section_from: '§ 6',
      section_to: 'Art 10',
      title: 'DSG',
    });
    expect(result.isError).not.toBe(true);
    const sent = searchLegislation.mock.calls[0]![0] as Record<string, unknown>;
    expect(sent.sectionFrom).toBe('6');
    expect(sent.sectionTo).toBe('10');
    expect(sent.sectionType).toBeUndefined();
    const notice = (result.structuredContent as Record<string, unknown>).notice as string;
    expect(notice).toContain('"6"');
    expect(notice).toContain('"10"');
    expect(notice).toContain('Paragraph');
    expect(notice).toContain('Artikel');
  });

  it.each([
    '§',
    '§§',
    'Art.',
    'Art',
    'Artikel',
    'Anl.',
    'Anlage',
    'Artikel10',
    'Paragraph6',
    '§ 6 Abs 1',
    'Art. iv',
  ])('leaves bare or non-matching value %j untouched with no fold notice', async (raw) => {
    // The bound narrows the collection, so the check on a symbol-only one finds it honored.
    const page = parseSearchResponse(fixture('search-brkons-multi.json'));
    searchLegislation.mockImplementation(async ({ sectionFrom }: LegislationSearchParams) => ({
      ...page,
      total: sectionFrom === undefined ? page.total + 1 : page.total,
    }));
    const result = await runToolContract(risSearchLegislation, {
      section_from: raw,
      title: 'DSG',
    });
    expect(result.isError).not.toBe(true);
    expect(searchLegislation.mock.calls[0]![0]).toMatchObject({ sectionFrom: raw });
    expect(result.structuredContent as Record<string, unknown>).not.toHaveProperty('notice');
  });

  it("places fold notice after page_size and before open-side/zero-hit notices, keeping 'Datenschutz*' unescaped", async () => {
    searchLegislation.mockResolvedValue(parseSearchResponse(fixture('search-zero-hits.json')));
    const result = await runToolContract(risSearchLegislation, {
      page_size: 50,
      query: 'Datenschutz*',
      section_from: '§ 6',
    });
    expect(result.isError).not.toBe(true);
    const notice = (result.structuredContent as Record<string, unknown>).notice as string;
    const pageIdx = notice.indexOf('page_size 50 served as 20');
    const foldIdx = notice.indexOf('section_from "6"');
    const zeroIdx = notice.indexOf('0 documents matched.');
    expect(pageIdx).toBeGreaterThanOrEqual(0);
    expect(foldIdx).toBeGreaterThan(pageIdx);
    expect(zeroIdx).toBeGreaterThan(foldIdx);
    expect(contentText(result)).toContain("'Datenschutz*'");
    expect(contentText(result)).not.toContain(String.raw`Datenschutz\*`);
  });

  it('places fold notice before an open-side force-window notice', async () => {
    searchLegislation.mockResolvedValue(parseSearchResponse(fixture('search-brkons-multi.json')));
    const result = await runToolContract(risSearchLegislation, {
      left_force_from: '2026-01-01',
      page_size: 50,
      section_from: '§ 6',
    });
    expect(result.isError).not.toBe(true);
    const notice = (result.structuredContent as Record<string, unknown>).notice as string;
    const pageIdx = notice.indexOf('page_size 50 served as 20');
    const foldIdx = notice.indexOf('section_from "6"');
    const openIdx = notice.indexOf('1 of 3 on this page has no in_force_until');
    expect(pageIdx).toBeGreaterThanOrEqual(0);
    expect(foldIdx).toBeGreaterThan(pageIdx);
    expect(openIdx).toBeGreaterThan(foldIdx);
  });
});

describe('risSearchLegislation — gazette_number and gazette_organ filters (#127)', () => {
  beforeEach(() => {
    searchLegislation.mockResolvedValue(parseSearchResponse(fixture('search-zero-hits.json')));
  });

  it('forwards gazette_number and gazette_organ on BrKons and standalone gazette_organ', async () => {
    const both = await runToolContract(risSearchLegislation, {
      gazette_number: '98/2025',
      gazette_organ: 'BGBl. I Nr.',
    });
    expect(both.isError).not.toBe(true);
    expect(searchLegislation.mock.calls[0]![0]).toMatchObject({
      application: 'BrKons',
      gazetteNumber: '98/2025',
      gazetteOrgan: 'BGBl. I Nr.',
    });

    const organOnly = await runToolContract(risSearchLegislation, {
      gazette_organ: 'BGBl. I Nr.',
    });
    expect(organOnly.isError).not.toBe(true);
    const sent = searchLegislation.mock.calls[1]![0] as Record<string, unknown>;
    expect(sent.gazetteOrgan).toBe('BGBl. I Nr.');
    expect(sent).not.toHaveProperty('gazetteNumber');
  });

  it.each(['72/2016', '6075-1', '8240/2-0'])(
    'accepts NÖ standard and systematic gazette_number %j on LrKons',
    async (gazetteNumber) => {
      const result = await runToolContract(risSearchLegislation, {
        gazette_number: gazetteNumber,
        scope: 'niederoesterreich',
      });
      expect(result.isError).not.toBe(true);
      expect(searchLegislation.mock.calls[0]![0]).toMatchObject({
        application: 'LrKons',
        gazetteNumber,
        state: 'niederoesterreich',
      });
    },
  );

  it.each(['98', 'BGBl. I Nr. 98/2025', '98/25', '98/2025\n', ' 98/2025 ', '', '   '])(
    'rejects invalid gazette_number %j at direct schema .safeParse naming both accepted shapes',
    (bad) => {
      const outcome = risSearchLegislation.input.safeParse({ gazette_number: bad });
      expect(outcome.success).toBe(false);
      expect(outcome.error?.issues[0]?.message).toContain('<number>/<YYYY>');
      expect(outcome.error?.issues[0]?.message).toContain('6075-1');
    },
  );

  it.each(['98', 'BGBl. I Nr. 98/2025', '98/25', '   ', '\t\n'])(
    'rejects invalid or whitespace-only gazette_number %j over runToolContract',
    async (bad) => {
      const result = await runToolContract(risSearchLegislation, { gazette_number: bad } as never);
      expectArgumentRejection(result, ['gazette_number: ', '<number>/<YYYY>', '6075-1']);
      expect(searchLegislation).not.toHaveBeenCalled();
    },
  );

  it.each(['98/2025\n', ' 98/2025 '])(
    'trims padded gazette_number %j over runToolContract and forwards "98/2025" (#939)',
    async (padded) => {
      const result = await runToolContract(risSearchLegislation, { gazette_number: padded });
      expect(result.isError).not.toBe(true);
      expect(searchLegislation).toHaveBeenCalledTimes(1);
      expect(searchLegislation.mock.calls[0]![0]).toMatchObject({
        application: 'BrKons',
        gazetteNumber: '98/2025',
      });
    },
  );

  it('reads gazette_number: "" as omitted over runToolContract (#138)', async () => {
    const result = await runToolContract(risSearchLegislation, { gazette_number: '' });
    expect(result.isError).not.toBe(true);
    expect(searchLegislation).toHaveBeenCalledTimes(1);
    expect(searchLegislation.mock.calls[0]![0]).not.toHaveProperty('gazetteNumber');
  });

  it.each([
    [{ gazette_number: '98/2025', municipality: 'Graz', scope: 'steiermark' }, 'gazette_number'],
    [{ gazette_organ: 'LGBl. Nr.', municipality: 'Graz', scope: 'steiermark' }, 'gazette_organ'],
    [{ gazette_number: '98/2025', language: 'english' }, 'gazette_number'],
    [{ gazette_organ: 'BGBl. I Nr.', language: 'english' }, 'gazette_organ'],
  ] as const)('rejects %j locally as scope_filter_mismatch', async (input, field) => {
    const err = await contractError(risSearchLegislation, input as never);
    expect(err.data).toMatchObject({ reason: 'scope_filter_mismatch' });
    expect(err.message).toContain(field);
    expect(searchLegislation).not.toHaveBeenCalled();
  });

  it('documents original-or-latest-change semantics and state organ spelling variants', () => {
    const numDesc = risSearchLegislation.input.shape.gazette_number.description ?? '';
    const orgDesc = risSearchLegislation.input.shape.gazette_organ.description ?? '';
    expect(numDesc).toMatch(/original|latest/iu);
    expect(orgDesc).toMatch(/original|latest/iu);
    expect(orgDesc).toContain('LGBl');
  });
});

describe('risSearchLegislation — Roman Artikel conversion (#183)', () => {
  beforeEach(() => {
    searchLegislation.mockResolvedValue(
      parseSearchResponse(fixture('search-brkons-egzpo-article-42.json')),
    );
  });

  it.each([
    ['federal', 'BrKons', undefined],
    ['wien', 'LrKons', 'wien'],
  ] as const)(
    'converts bare uppercase Roman Artikel bounds to Arabic on %s (%s) with a notice',
    async (scope, application, state) => {
      const result = await runToolContract(risSearchLegislation, {
        in_force_as_of: '2026-12-22',
        scope,
        section_from: 'XLII',
        section_to: 'XLII',
        section_type: 'Artikel',
        title: 'EGZPO',
      });
      expect(result.isError).not.toBe(true);
      expect(searchLegislation).toHaveBeenCalledTimes(1);
      expect(searchLegislation.mock.calls[0]![0]).toMatchObject({
        application,
        sectionFrom: '42',
        sectionTo: '42',
        sectionType: 'Artikel',
        ...(state !== undefined && { state }),
      });
      const notice = (result.structuredContent as Record<string, unknown>).notice as string;
      expect(notice).toContain('XLII');
      expect(notice).toContain('"42"');
      expect(contentText(result)).toContain(`> ${notice}`);
    },
  );

  it.each([
    ['Art. III', 'Art. III', '3', '3'],
    ['Art. XIIIa', 'Art. XIIIa', '13a', '13a'],
    ['Artikel II', 'Artikel IV', '2', '4'],
    ['Art. II', 'IV', '2', '4'],
  ] as const)(
    'converts prefixed Roman Artikel %j–%j to %j–%j when section_type is unset',
    async (section_from, section_to, expectedFrom, expectedTo) => {
      const result = await runToolContract(risSearchLegislation, {
        in_force_as_of: '2026-12-22',
        section_from,
        section_to,
        title: 'EGVG',
      });
      expect(result.isError).not.toBe(true);
      expect(searchLegislation.mock.calls[0]![0]).toMatchObject({
        sectionFrom: expectedFrom,
        sectionTo: expectedTo,
        sectionType: 'Artikel',
      });
      const notice = (result.structuredContent as Record<string, unknown>).notice as string;
      expect(notice).toContain(`"${expectedFrom}"`);
      expect(notice).toContain(`"${expectedTo}"`);
      expect(contentText(result)).toContain(`> ${notice}`);
    },
  );

  it.each([
    { section_from: 'IV', section_to: 'II', section_type: 'Artikel' as const },
    { section_from: 'Art. IV', section_to: 'Art. II' },
  ])('catches reversed Roman Artikel range %j locally with 0 RIS requests', async (range) => {
    const result = await runToolContract(risSearchLegislation, {
      ...range,
      in_force_as_of: '2026-12-22',
      title: 'EGVG',
    });
    expect(result.isError).not.toBe(true);
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(result.structuredContent).toMatchObject({ results: [], totalCount: 0 });
    const notice = (result.structuredContent as Record<string, unknown>).notice as string;
    expect(notice).toContain('section_from 4 is after section_to 2');
    expect(notice).toContain('section_from 2, section_to 4');
    expect(contentText(result)).toContain(`> ${notice}`);
  });

  it.each([
    ['Anl. I', 'Anl. I', undefined, 'I', 'Anlage'],
    ['Anlage II', 'Anlage II', undefined, 'II', 'Anlage'],
    ['I', 'I', 'Anlage', 'I', 'Anlage'],
    ['IV', 'IV', 'Alle', 'IV', 'Alle'],
    ['IV', 'IV', 'Paragraph', 'IV', 'Paragraph'],
    ['IIII', 'IIII', 'Artikel', 'IIII', 'Artikel'],
    ['VX', 'VX', 'Artikel', 'VX', 'Artikel'],
    ['IM', 'IM', 'Artikel', 'IM', 'Artikel'],
    ['iv', 'iv', 'Artikel', 'iv', 'Artikel'],
  ] as const)(
    'leaves %j–%j (section_type %j) unconverted as %j',
    async (section_from, section_to, section_type, expected, expectedType) => {
      const result = await runToolContract(risSearchLegislation, {
        section_from,
        section_to,
        ...(section_type !== undefined && { section_type }),
        title: 'EGVG',
      });
      expect(result.isError).not.toBe(true);
      expect(searchLegislation.mock.calls[0]![0]).toMatchObject({
        sectionFrom: expected,
        sectionTo: expected,
        sectionType: expectedType,
      });
      const notice = (result.structuredContent as Record<string, unknown>).notice as
        | string
        | undefined;
      expect(notice ?? '').not.toContain('Converted Roman');
    },
  );

  it('documents Roman conversion on Artikel and that Anlage stays as typed', () => {
    const fromDesc = risSearchLegislation.input.shape.section_from.description ?? '';
    expect(fromDesc).toContain('Artikel');
    expect(fromDesc).toContain('Anlage');
    expect(fromDesc).toMatch(/Roman/i);
  });
});
