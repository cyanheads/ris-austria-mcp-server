/**
 * @fileoverview Tests for the ris_search_case_law tool — local court-conditional-filter
 * guards (rejected before any network call), error-contract mapping, zero-hit notices,
 * and record-mapping/format() parity. The RIS service module is mocked so the suite is
 * fully offline; success-path fixtures are run through the real normalizer so results
 * stay realistic.
 * @module tests/tools/ris-search-case-law.tool.test
 */

import { readFileSync } from 'node:fs';

import { z } from '@cyanheads/mcp-ts-core';
import {
  JsonRpcErrorCode,
  McpError,
  serviceUnavailable,
  timeout,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { risLookupCitation } from '@/mcp-server/tools/definitions/ris-lookup-citation.tool.js';
import {
  type CaseLawRecord,
  risSearchCaseLaw,
} from '@/mcp-server/tools/definitions/ris-search-case-law.tool.js';
import { parseSearchResponse } from '@/services/ris/normalizer.js';
import { RIS_COURTS } from '@/services/ris/reference/index.js';
import { buildCaseLawRequest, type CaseLawSearchParams } from '@/services/ris/request-builder.js';
import type { RisHit, RisJudikaturMetadata, RisSearchResult } from '@/services/ris/types.js';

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
  readFormatBlock,
  successNotice,
  type ToolResult,
  type TotalOf,
  type WireError,
} from './_wire.js';

const { searchCaseLaw } = vi.hoisted(() => ({ searchCaseLaw: vi.fn() }));

vi.mock('@/services/ris/ris-service.js', () => ({
  getRisService: () => ({ searchCaseLaw }),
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
  searchCaseLaw.mockReset();
});

it('suggests an umlaut spelling on a miss without changing the request (#164)', async () => {
  searchCaseLaw.mockResolvedValue(parseSearchResponse(fixture('search-zero-hits.json')));
  const result = await runToolContract(risSearchCaseLaw, { court: 'vfgh', norm: 'Art. 6 Aerzte*' });
  expect(searchCaseLaw).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(searchCaseLaw.mock.calls[0]![0])).toContain('Aerzte*');
  expect(result.structuredContent).toMatchObject({
    notice: expect.stringContaining('Art. 6 Ärzte*'),
  });
  expect(readCommonMark(contentText(result))).toContain('Art. 6 Ärzte*');
});

it('searches a typographic phrase with straight quotes and reports it once (#157)', async () => {
  searchCaseLaw.mockResolvedValue(parseSearchResponse(fixture('search-zero-hits.json')));
  const result = await runToolContract(risSearchCaseLaw, {
    court: 'vfgh',
    query: '„höhere Gewalt“ UND "mehr Geld"',
  });
  expect(searchCaseLaw).toHaveBeenCalledTimes(1);
  expect(searchCaseLaw.mock.calls[0]![0]).toMatchObject({
    query: '"höhere Gewalt" UND "mehr Geld"',
  });
  expect(result.structuredContent).toMatchObject({
    notice: expect.stringContaining('straight double quotes'),
  });
  expect(contentText(result).match(/straight double quotes/g)).toHaveLength(1);
});

it.each([
  ['GZ: 2026-0.863.263', '2026-0.863.263'],
  ['2026-0.863.263', '2026-0.863.263'],
  ['GZ', 'GZ'],
  ['GZette', 'GZette'],
])('searches %s as %s (#163)', async (case_number, expected) => {
  searchCaseLaw.mockResolvedValue({ hits: [], page: 1, pageSize: 20, total: 0 });
  const result = await runToolContract(risSearchCaseLaw, { court: 'dsk', case_number });
  expect(searchCaseLaw.mock.calls[0]?.[0].caseNumber).toBe(expected);
  const notice = `case_number searched as ${expected}`;
  expect(successNotice(result)?.includes(notice)).toBe(case_number !== expected);
  expect(contentText(result).includes(notice)).toBe(case_number !== expected);
});

describe('risSearchCaseLaw — local guards (no service call)', () => {
  it.each(RIS_COURTS)(
    'restricts index to supported courts ($code) (#165)',
    async ({ code: court }) => {
      searchCaseLaw.mockResolvedValue(parseSearchResponse(fixture('search-zero-hits.json')));
      const result = await runToolContract(risSearchCaseLaw, { court, index: 'Datenschutz' });
      if (['vwgh', 'vfgh', 'uvs', 'normenliste'].includes(court)) {
        expect(result.structuredContent).toMatchObject({ totalCount: 0 });
        expect(searchCaseLaw.mock.calls[0]![0]).toMatchObject({ court, index: 'Datenschutz' });
      } else {
        expect(searchCaseLaw).not.toHaveBeenCalled();
        expect(result.structuredContent).toMatchObject({
          error: {
            data: {
              reason: 'court_filter_mismatch',
              recovery: { hint: expect.stringContaining('index') },
            },
          },
        });
        expect(contentText(result)).toContain('court_filter_mismatch');
      }
    },
  );
  it('rejects issuing_body sent with a court outside dsk/dok/pvak/verg', async () => {
    const ctx = createMockContext({ errors: risSearchCaseLaw.errors });
    const input = risSearchCaseLaw.input.parse({
      court: 'vfgh',
      issuing_body: 'Datenschutzbehoerde',
    });
    const err = await captureError(risSearchCaseLaw.handler(input, ctx));
    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.data).toMatchObject({ reason: 'court_filter_mismatch' });
    expect(err.message).toContain('issuing_body');
    expect(err.message).toContain("got 'vfgh'");
    expect(searchCaseLaw).not.toHaveBeenCalled();
  });

  it('rejects collection_number sent with a court outside vfgh/vwgh/uvs', async () => {
    const ctx = createMockContext({ errors: risSearchCaseLaw.errors });
    const input = risSearchCaseLaw.input.parse({
      court: 'justiz',
      collection_number: 'VfSlg 19.632/2012',
    });
    const err = await captureError(risSearchCaseLaw.handler(input, ctx));
    expect(err.data).toMatchObject({ reason: 'court_filter_mismatch' });
    expect(err.message).toContain('collection_number');
    expect(err.message).toContain("got 'justiz'");
    expect(searchCaseLaw).not.toHaveBeenCalled();
  });

  it('rejects state sent with a court outside lvwg/uvs', async () => {
    const ctx = createMockContext({ errors: risSearchCaseLaw.errors });
    const input = risSearchCaseLaw.input.parse({ court: 'vfgh', state: 'wien' });
    const err = await captureError(risSearchCaseLaw.handler(input, ctx));
    expect(err.data).toMatchObject({ reason: 'court_filter_mismatch' });
    expect(err.message).toContain('state');
    expect(err.message).toContain('lvwg/uvs');
    expect(searchCaseLaw).not.toHaveBeenCalled();
  });

  it('rejects party sent with a non-upts court', async () => {
    const ctx = createMockContext({ errors: risSearchCaseLaw.errors });
    const input = risSearchCaseLaw.input.parse({ court: 'vfgh', party: 'SPÖ' });
    const err = await captureError(risSearchCaseLaw.handler(input, ctx));
    expect(err.data).toMatchObject({ reason: 'court_filter_mismatch' });
    expect(err.message).toContain('party');
    expect(err.message).toContain('upts');
    expect(searchCaseLaw).not.toHaveBeenCalled();
  });

  it('rejects case_number sent with court normenliste (a norm index, not decisions)', async () => {
    const ctx = createMockContext({ errors: risSearchCaseLaw.errors });
    const input = risSearchCaseLaw.input.parse({ court: 'normenliste', case_number: 'G 287/2022' });
    const err = await captureError(risSearchCaseLaw.handler(input, ctx));
    expect(err.data).toMatchObject({ reason: 'court_filter_mismatch' });
    expect(err.message).toContain('case_number');
    expect(err.message).toContain('normenliste');
    expect(searchCaseLaw).not.toHaveBeenCalled();
  });

  it('rejects a non-default decision_type sent with court upts', async () => {
    const ctx = createMockContext({ errors: risSearchCaseLaw.errors });
    const input = risSearchCaseLaw.input.parse({ court: 'upts', decision_type: 'headnote' });
    const err = await captureError(risSearchCaseLaw.handler(input, ctx));
    expect(err.data).toMatchObject({ reason: 'court_filter_mismatch' });
    expect(err.message).toContain('decision_type');
    expect(err.message).toContain('upts');
    expect(searchCaseLaw).not.toHaveBeenCalled();
  });

  it('rejects decision_kind for a court with no Entscheidungsart parameter', async () => {
    const ctx = createMockContext({ errors: risSearchCaseLaw.errors });
    const input = risSearchCaseLaw.input.parse({ court: 'normenliste', decision_kind: 'anything' });
    const err = await captureError(risSearchCaseLaw.handler(input, ctx));
    expect(err.data).toMatchObject({ reason: 'court_filter_mismatch' });
    expect(err.message).toContain('decision_kind');
    expect(err.message).toContain('normenliste');
    expect(searchCaseLaw).not.toHaveBeenCalled();
  });

  it('rejects an invalid decision_kind value for a court that has the parameter (invalid_query)', async () => {
    const ctx = createMockContext({ errors: risSearchCaseLaw.errors });
    const input = risSearchCaseLaw.input.parse({ court: 'vfgh', decision_kind: 'NotARealKind' });
    const err = await captureError(risSearchCaseLaw.handler(input, ctx));
    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.data).toMatchObject({ reason: 'invalid_query' });
    expect(err.message).toContain("decision_kind 'NotARealKind'");
    expect(err.message).toContain('Erkenntnis');
    expect(searchCaseLaw).not.toHaveBeenCalled();
  });

  it('rejects a subject_area value outside the Justiz Fachgebiet taxonomy (invalid_query)', async () => {
    const ctx = createMockContext({ errors: risSearchCaseLaw.errors });
    const input = risSearchCaseLaw.input.parse({ court: 'justiz', subject_area: 'NotARealArea' });
    const err = await captureError(risSearchCaseLaw.handler(input, ctx));
    expect(err.data).toMatchObject({ reason: 'invalid_query' });
    expect(err.message).toContain("subject_area 'NotARealArea'");
    expect(err.message).toContain('justiz_subject_areas');
    expect(searchCaseLaw).not.toHaveBeenCalled();
  });

  it.each([
    [
      { court: 'vfgh', decision_kind: 'NotARealKind' } as const,
      'Set decision_kind to one of: Beschluss, Erkenntnis, Vergleich, KeineAngabe — or omit decision_kind.',
    ],
    [
      { court: 'justiz', subject_area: 'NotARealArea' } as const,
      'Change or drop subject_area, as the message describes.',
    ],
  ])(
    'recovers from a local value rejection by naming the field, never the page: %j',
    async (input, hint) => {
      const result = await runToolContract(risSearchCaseLaw, input);
      const err = (result.structuredContent as { error: WireError }).error;
      expect(err.data).toMatchObject({ reason: 'invalid_query' });
      expect(err.data?.recovery).toEqual({ hint });
      expect(contentText(result)).toContain(hint);
      expect(contentText(result)).not.toMatch(/page/iu);
    },
  );

  it('rejects a reversed decided window under normenliste as court_filter_mismatch, not as a reversed window (#92)', async () => {
    const ctx = createMockContext({ errors: risSearchCaseLaw.errors });
    const input = risSearchCaseLaw.input.parse({
      court: 'normenliste',
      decided_from: '2025-06-30',
      decided_to: '2025-01-01',
    });
    const err = await captureError(risSearchCaseLaw.handler(input, ctx));
    expect(err.data).toMatchObject({ reason: 'court_filter_mismatch' });
    expect(err.message).toContain('decided_from');
    expect(searchCaseLaw).not.toHaveBeenCalled();
  });
});

describe('risSearchCaseLaw — issuing_body against the dsk/pvak enumerations (#61)', () => {
  /** Each court's EntscheidendeBehoerde enumeration (OGD v2.6 WSDL), in reference-table order. */
  const BODIES = {
    dsk: ['Datenschutzbehoerde', 'Datenschutzkommission', 'ParlamentarischesDatenschutzkomitee'],
    pvak: ['Personalvertretungsaufsichtsbehoerde', 'PersonalvertretungsAufsichtskommission'],
  } as const;

  beforeEach(() => {
    searchCaseLaw.mockResolvedValue(parseSearchResponse(fixture('search-zero-hits.json')));
  });

  it.each(
    (['dsk', 'pvak'] as const).flatMap((court) =>
      BODIES[court].flatMap((value) =>
        // Surrounding whitespace is not part of the value.
        [value, value.toLowerCase(), value.toUpperCase(), ` ${value}`, `${value} \t`].map(
          (sent) => [court, sent, value] as const,
        ),
      ),
    ),
  )('%s: issuing_body %s is sent as %s', async (court, sent, canonical) => {
    const result = await runToolContract(risSearchCaseLaw, { court, issuing_body: sent });
    expect(result.isError).not.toBe(true);
    expect(searchCaseLaw.mock.calls[0]![0]).toMatchObject({ issuingBody: canonical });
  });

  it.each(
    (['dsk', 'pvak'] as const).flatMap((court) =>
      ['Undefined', 'undefined', ' Undefined '].map((value) => [court, value] as const),
    ),
  )(
    '%s: issuing_body %s is RIS’s no-filter member and is sent as no filter',
    async (court, value) => {
      const result = await runToolContract(risSearchCaseLaw, { court, issuing_body: value });
      expect(result.isError).not.toBe(true);
      expect(searchCaseLaw.mock.calls[0]![0]).not.toHaveProperty('issuingBody');
    },
  );

  it.each(
    (['dsk', 'pvak'] as const).flatMap((court) =>
      ['Bogus', 'Datenschutzbehörde', 'Datenschutz'].map((value) => [court, value] as const),
    ),
  )(
    '%s: issuing_body %s is rejected before any RIS call, naming the field to correct',
    async (court, value) => {
      const result = await runToolContract(risSearchCaseLaw, { court, issuing_body: value });
      const err = (result.structuredContent as { error: WireError }).error;
      const values = BODIES[court];
      expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(err.data).toMatchObject({ reason: 'invalid_query' });
      expect(err.message).toBe(
        `issuing_body '${value}' is not a valid EntscheidendeBehoerde for court '${court}'. Valid values: ${values.join(' | ')}.`,
      );
      const hint = `Set issuing_body to one of: ${values.join(', ')} — or omit issuing_body.`;
      expect(err.data?.recovery).toEqual({ hint });
      expect(contentText(result)).toContain(hint);
      expect(contentText(result)).not.toMatch(/page/iu);
      expect(searchCaseLaw).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['dok', 'Bogus'],
    ['verg', 'undefined'],
  ] as const)('%s keeps forwarding issuing_body %s as free text', async (court, value) => {
    const result = await runToolContract(risSearchCaseLaw, { court, issuing_body: value });
    expect(result.isError).not.toBe(true);
    expect(searchCaseLaw.mock.calls[0]![0]).toMatchObject({ issuingBody: value });
  });

  it('lists the issuing_body values per court in its description', () => {
    const description = risSearchCaseLaw.input.shape.issuing_body.description ?? '';
    for (const value of [...BODIES.dsk, ...BODIES.pvak]) expect(description).toContain(value);
  });
});

describe('risSearchCaseLaw — description routes a known cite to ris_lookup_citation', () => {
  it('names the ECLI among the cites ris_lookup_citation resolves directly', () => {
    expect(risSearchCaseLaw.description).toContain(
      'For a known Geschäftszahl, ECLI, or VfSlg/VwSlg cite, ris_lookup_citation resolves it directly.',
    );
  });
});

describe('risSearchCaseLaw — error mapping', () => {
  // The handler's `.catch()` re-maps in-band RIS errors surfaced by the service onto this
  // tool's declared contract: a Client error (ValidationError) becomes invalid_query
  // (ValidationError) and a transport/Server error (ServiceUnavailable) becomes
  // upstream_error — each carrying the original RIS message plus reason + recovery on the wire.
  it('maps a service ValidationError rejection to the invalid_query contract error', async () => {
    const upstreamError = validationError("The 'Entscheidungsart' element is invalid.", {
      risApplication: 'Vfgh',
    });
    searchCaseLaw.mockRejectedValue(upstreamError);
    const ctx = createMockContext({ errors: risSearchCaseLaw.errors });
    const input = risSearchCaseLaw.input.parse({ court: 'vfgh', query: 'Datenschutz' });
    const err = await captureError(risSearchCaseLaw.handler(input, ctx));
    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.data).toMatchObject({ reason: 'invalid_query' });
    expect(err.message).toContain("'Entscheidungsart' element is invalid.");
  });

  it('maps a service ServiceUnavailable rejection to the upstream_error contract error', async () => {
    const upstreamError = serviceUnavailable('RIS returned a non-JSON response.', {});
    searchCaseLaw.mockRejectedValue(upstreamError);
    const ctx = createMockContext({ errors: risSearchCaseLaw.errors });
    const input = risSearchCaseLaw.input.parse({ court: 'vfgh', query: 'Datenschutz' });
    const err = await captureError(risSearchCaseLaw.handler(input, ctx));
    expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(err.data).toMatchObject({ reason: 'upstream_error', retryable: true });
  });

  it('maps a fetch deadline to upstream_timeout, keeping -32004 on the wire', async () => {
    // fetchWithTimeout classifies its own deadline as Timeout, not ServiceUnavailable. A
    // widened upstream_error guard would report -32000 for it, since ctx.fail resolves the
    // code from the contract entry — so the deadline needs its own declared reason.
    searchCaseLaw.mockRejectedValue(timeout('fetch GET https://data.bka.gv.at timed out.', {}));
    const err = await contractError(risSearchCaseLaw, { court: 'vfgh', query: 'Datenschutz' });
    expect(err.code).toBe(JsonRpcErrorCode.Timeout);
    expect(err.data).toMatchObject({ reason: 'upstream_timeout', retryable: true });
    expect(err.data?.recovery).toMatchObject({
      hint: expect.stringContaining('retry the same search'),
    });
  });

  it('states a request-builder rejection of a schema-valid sort_by in the caller’s vocabulary', async () => {
    // court: normenliste + sort_by: decision_date passes the input schema, then the builder
    // rejects it. The builder speaks its own vocabulary — the service param name `sortBy`
    // and the RIS application code `Normenliste`, neither of which the caller sent — so the
    // handler restates the rejection over the input field and court value it did send (#29).
    searchCaseLaw.mockImplementation(async (params: CaseLawSearchParams) => {
      buildCaseLawRequest(params);
      throw new Error('unreachable — the builder was expected to reject these params');
    });
    const err = await contractError(risSearchCaseLaw, {
      court: 'normenliste',
      sort_by: 'decision_date',
    });
    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.data).toMatchObject({ reason: 'invalid_query' });
    expect(err.message).toBe(
      "sort_by is not available for court 'normenliste' — the VwGH norm index lists laws rather than decisions, so it carries no decision date or case number to sort on. Drop sort_by, or search court: 'vwgh' for the decisions themselves.",
    );
    // Nothing the caller could not have written itself survives into the message.
    expect(err.message).not.toContain('sortBy');
    expect(err.message).not.toContain('Normenliste');
    expect(err.message).not.toContain('silently ignored upstream');
    // A local rejection is never a page past the end: its recovery names the field (#59).
    expect(err.data?.recovery).toEqual({
      hint: 'Change or drop sort_by, as the message describes.',
    });
  });

  it('leads the recovery hint with the page for an out-of-range page (#30)', async () => {
    // RIS answers a page past the end with a German message that names no element, so
    // "correct the parameter named in the message" resolves to nothing and the reference
    // topics are dead ends. The page has to come first in the hint.
    searchCaseLaw.mockRejectedValue(
      validationError('Die Seitennummer ist höher als die Anzahl der verfügbaren Seiten', {}),
    );
    const err = await contractError(risSearchCaseLaw, {
      court: 'vfgh',
      query: 'Datenschutz',
      page: 9999,
    });
    expect(err.data).toMatchObject({ reason: 'invalid_query' });
    expect(err.message).toContain('Seitennummer');
    expect(err.data?.recovery).toMatchObject({
      hint: expect.stringMatching(
        /^For a page past the end, request a lower page, starting from 1\./u,
      ),
    });
  });
});

describe('risSearchCaseLaw — zero-hit notices', () => {
  const zeroHitsResult = parseSearchResponse(fixture('search-zero-hits.json'));

  beforeEach(() => {
    searchCaseLaw.mockResolvedValue(zeroHitsResult);
  });

  it('includes the per-court base fragment', async () => {
    const ctx = createMockContext({ errors: risSearchCaseLaw.errors });
    const input = risSearchCaseLaw.input.parse({ court: 'vfgh' });
    await risSearchCaseLaw.handler(input, ctx);
    const notice = getEnrichment(ctx).notice as string;
    expect(notice).toContain('0 decisions in vfgh. Other courts are separate calls');
  });

  it('includes the Geschäftszahl-format guidance when case_number is set', async () => {
    const ctx = createMockContext({ errors: risSearchCaseLaw.errors });
    const input = risSearchCaseLaw.input.parse({ court: 'vfgh', case_number: 'G 287/2022' });
    await risSearchCaseLaw.handler(input, ctx);
    const notice = getEnrichment(ctx).notice as string;
    expect(notice).toContain('Geschäftszahl formats differ per court');
  });

  it('includes the norm-format guidance when norm is set', async () => {
    const ctx = createMockContext({ errors: risSearchCaseLaw.errors });
    const input = risSearchCaseLaw.input.parse({ court: 'vfgh', norm: 'DSG §1' });
    await risSearchCaseLaw.handler(input, ctx);
    const notice = getEnrichment(ctx).notice as string;
    expect(notice).toContain("norm must match RIS's cited-norm format");
  });

  it('includes the coverage-start-year guidance when decided_to predates the court window', async () => {
    const ctx = createMockContext({ errors: risSearchCaseLaw.errors });
    const input = risSearchCaseLaw.input.parse({ court: 'bvwg', decided_to: '2010-01-01' });
    await risSearchCaseLaw.handler(input, ctx);
    const notice = getEnrichment(ctx).notice as string;
    expect(notice).toContain('bvwg coverage starts 2014');
  });

  it('includes the historical-court successor guidance', async () => {
    const ctx = createMockContext({ errors: risSearchCaseLaw.errors });
    const input = risSearchCaseLaw.input.parse({ court: 'uvs' });
    await risSearchCaseLaw.handler(input, ctx);
    const notice = getEnrichment(ctx).notice as string;
    expect(notice).toContain('uvs is historical');
    expect(notice).toContain('its successor is lvwg');
  });

  // RIS tags Justiz decision texts, not headnotes, with Fachgebiet and Entscheidungsart (#116).
  const UNTAGGED =
    'No tagged Justiz decision text matched — RIS tags only part of its decision texts with subject_area and decision_kind, mostly those decided from 2023 on, and no headnotes; find untagged decisions with query or norm.';
  const HEADNOTES_UNTAGGED =
    'Justiz headnotes (Rechtssätze) carry no subject_area or decision_kind tags, so these filters match no headnote — search decision_type full_text or all for the tagged decision texts.';
  const TAG_FILTERS = [
    { subject_area: 'Datenschutzrecht' },
    { decision_kind: 'Ordentliche Erledigung (Sachentscheidung)' },
  ] as const;

  it.each(
    TAG_FILTERS.flatMap((filter) =>
      (['all', 'full_text'] as const).map((decisionType) => [filter, decisionType] as const),
    ),
  )(
    'says no tagged justiz decision text matched %j under decision_type %s',
    async (filter, decisionType) => {
      const ctx = createMockContext({ errors: risSearchCaseLaw.errors });
      const input = risSearchCaseLaw.input.parse({
        court: 'justiz',
        decision_type: decisionType,
        ...filter,
      });
      await risSearchCaseLaw.handler(input, ctx);
      const notice = getEnrichment(ctx).notice as string;
      expect(notice).toBe(
        `0 decisions in justiz. Other courts are separate calls — repeat per court. ${UNTAGGED}`,
      );
      expect(notice).not.toContain('not yet populated');
      expect(notice).not.toContain('drop the filter');
    },
  );

  it.each(TAG_FILTERS)(
    'says justiz headnotes carry no tags under decision_type headnote, on both surfaces: %j',
    async (filter) => {
      const result = await runToolContract(risSearchCaseLaw, {
        court: 'justiz',
        decision_type: 'headnote',
        ...filter,
      });
      expect(result.isError).not.toBe(true);
      const { notice } = result.structuredContent as { notice: string };
      expect(notice).toBe(
        `0 decisions in justiz. Other courts are separate calls — repeat per court. ${HEADNOTES_UNTAGGED}`,
      );
      expect(contentText(result)).toContain(HEADNOTES_UNTAGGED);
      expect(contentText(result)).not.toContain(UNTAGGED);
    },
  );

  it('adds no tag sentence to another court’s decision_kind zero-hit', async () => {
    const ctx = createMockContext({ errors: risSearchCaseLaw.errors });
    const input = risSearchCaseLaw.input.parse({ court: 'vfgh', decision_kind: 'Erkenntnis' });
    await risSearchCaseLaw.handler(input, ctx);
    expect(getEnrichment(ctx).notice).toBe(
      '0 decisions in vfgh. Other courts are separate calls — repeat per court.',
    );
  });
});

describe('VwGH pending decisions (#162)', () => {
  const empty = parseSearchResponse(fixture('search-zero-hits.json'));
  const pending = parseSearchResponse(fixture('search-vwgh-2026-03-0027-both.json'));

  it('shows the pending flag on a decision and its citation without inventing citations', async () => {
    searchCaseLaw.mockResolvedValue(pending);
    const search = await runToolContract(risSearchCaseLaw, { court: 'vwgh', query: 'WaffG' });
    const lookup = await runToolContract(risLookupCitation, { citation: 'Ra 2026/03/0027' });
    const record = { evaluation_pending: true, indexes: [], norms_cited: [] };
    expect(search.structuredContent).toMatchObject({ results: [record] });
    expect(lookup.structuredContent).toMatchObject({ record });
    for (const result of [search, lookup]) {
      expect(contentText(result)).toMatch(/evaluation[_ ]pending.*true/i);
      expect(JSON.stringify(result)).not.toContain('Auswertung in Arbeit!');
    }
  });

  it('counts across the court and the same dates, independently of narrower filters', async () => {
    searchCaseLaw
      .mockResolvedValueOnce({ ...empty, pageSize: 20 })
      .mockResolvedValueOnce({ ...pending, total: 54 });
    const result = await runToolContract(risSearchCaseLaw, {
      court: 'vwgh',
      norm: 'WaffG 1996 §22',
      query: 'WaffG',
      decided_from: '2026-10-01',
      page_size: 50,
    });
    expect(result.structuredContent).toMatchObject({ totalCount: 0, results: [], pageSize: 20 });
    expect(searchCaseLaw).toHaveBeenCalledTimes(2);
    expectSharedBudget(searchCaseLaw);
    expect(searchCaseLaw.mock.calls[1]![0]).toEqual({
      court: 'vwgh',
      norm: '"Auswertung in Arbeit"',
      decidedFrom: '2026-10-01',
      pageSize: 10,
    });
    const text = readCommonMark(contentText(result));
    expect(text).toContain('54');
    expect(text).toContain('Auswertung in Arbeit');
    expect(result.structuredContent).toMatchObject({ notice: expect.stringContaining('54') });
  });

  it.each([
    [JsonRpcErrorCode.Forbidden, 'refused access'],
    [JsonRpcErrorCode.NotFound, 'RIS_API_BASE_URL'],
    [JsonRpcErrorCode.RateLimited, 'Wait before retrying'],
  ] as const)('discloses a count refusal %i', async (code, advice) => {
    searchCaseLaw.mockResolvedValueOnce(empty).mockRejectedValueOnce(new McpError(code, 'refused'));
    const result = await runToolContract(risSearchCaseLaw, { court: 'vwgh', norm: 'DSG §1' });
    expect(result.structuredContent).toMatchObject({ notice: expect.stringContaining(advice) });
    expect(readCommonMark(contentText(result))).toContain(advice);
  });

  it.each<[unknown, string]>([
    [120, 'Honor Retry-After (120 s)'],
    [0, 'Honor Retry-After (0 s)'],
    ['120', 'Wait before retrying'],
    ['Thu, 07 Jan 2027 12:00:00 GMT', 'Wait before retrying'],
    ['120 seconds', 'Wait before retrying'],
    ['[retry](https://example.org)', 'Wait before retrying'],
    [-1, 'Wait before retrying'],
  ])('handles a Retry-After value of %j on the optional read', async (retryAfter, advice) => {
    const error = new McpError(JsonRpcErrorCode.RateLimited, 'refused', { retryAfter });
    searchCaseLaw.mockResolvedValueOnce(empty).mockRejectedValueOnce(error);
    const result = await runToolContract(risSearchCaseLaw, { court: 'vwgh', norm: 'DSG §1' });
    expect(result.structuredContent).toMatchObject({ notice: expect.stringContaining(advice) });
    expect(readCommonMark(contentText(result))).toContain(advice);
    if (advice.startsWith('Wait') && typeof retryAfter === 'string') {
      expect(JSON.stringify(result)).not.toContain(retryAfter);
    }
  });

  it('propagates cancellation of the optional count', async () => {
    const cancelled = new McpError(JsonRpcErrorCode.RequestCancelled, 'cancelled');
    searchCaseLaw.mockResolvedValueOnce(empty).mockRejectedValueOnce(cancelled);
    const input = risSearchCaseLaw.input.parse({ court: 'vwgh', norm: 'DSG §1' });
    const ctx = createMockContext({ errors: risSearchCaseLaw.errors });
    await expect(risSearchCaseLaw.handler(input, ctx)).rejects.toBe(cancelled);
  });

  it('retains hits and reports an unavailable count', async () => {
    searchCaseLaw.mockResolvedValueOnce(pending).mockRejectedValueOnce(timeout('failed'));
    const result = await runToolContract(risSearchCaseLaw, { court: 'vwgh', norm: 'DSG §1' });
    expect(result.structuredContent).toMatchObject({
      totalCount: 1,
      notice: expect.stringContaining('unavailable'),
    });
    expect(contentText(result)).toContain('unavailable');
  });

  it.each([
    'Auswertung in Arbeit!',
    'Auswertung in Arbeit',
    '"Auswertung in Arbeit"',
    '"Auswertung in Arbeit!"',
  ])('skips an explicit %s search', async (norm) => {
    searchCaseLaw.mockResolvedValue(pending);
    await runToolContract(risSearchCaseLaw, { court: 'vwgh', norm });
    expect(searchCaseLaw).toHaveBeenCalledTimes(1);
  });

  it('uses a calendar year in Vienna and never counts on later pages', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-21T23:15:00Z'));
      searchCaseLaw.mockResolvedValue(empty);
      for (const options of [
        { decided_to: '2025-12-21' },
        { page: 2 },
        { decided_to: '2025-12-22' },
      ]) {
        await runToolContract(risSearchCaseLaw, { court: 'vwgh', norm: 'DSG §1', ...options });
      }
      expect(searchCaseLaw).toHaveBeenCalledTimes(4);
      expect(searchCaseLaw.mock.calls[3]![0]).toMatchObject({
        decidedTo: '2025-12-22',
        norm: '"Auswertung in Arbeit"',
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

// Use a closed historical window to isolate spelling guidance from the recent VwGH count.
describe('risSearchCaseLaw — a norm article searched under every spelling (#108)', () => {
  const EXPRESSION = '(Art6 DSGVO) ODER (Art 6 DSGVO) ODER (Artikel 6 DSGVO)';
  const REWRITE = `norm searched as ${EXPRESSION} — RIS indexes an article as Art6, Art 6, or Artikel 6, and each spelling matches only entries indexed that way.`;

  /** The notice structuredContent carries, asserted to read back as one block quote in content[]. */
  function expectNoticeReadBack(result: ToolResult): string {
    expect(result.isError).not.toBe(true);
    const { notice } = result.structuredContent as { notice?: string };
    if (notice === undefined) throw new Error('expected a notice in structuredContent');
    const trailer = result.content.at(-1);
    if (trailer?.type !== 'text') throw new Error('expected a text trailer in content[]');
    expect(readCommonMark(trailer.text)).toContain(
      ['⟨blockquote_open⟩', notice, '⟨blockquote_close⟩'].join('\n\n'),
    );
    return notice;
  }

  it('sends a spaced article as the three-spelling expression and names it in the notice', async () => {
    searchCaseLaw.mockResolvedValue(parseSearchResponse(fixture('search-vfgh.json')));
    const result = await runToolContract(risSearchCaseLaw, {
      court: 'vwgh',
      norm: 'Art. 6 DSGVO',
      decided_to: '2020-12-31',
    });

    expect(searchCaseLaw.mock.calls[0]![0]).toMatchObject({ norm: EXPRESSION });
    expect(expectNoticeReadBack(result)).toBe(REWRITE);
  });

  it('sends a joined article as the three-spelling expression too', async () => {
    searchCaseLaw.mockResolvedValue(parseSearchResponse(fixture('search-vfgh.json')));
    const result = await runToolContract(risSearchCaseLaw, {
      court: 'vwgh',
      norm: 'DSGVO Art32',
      decided_to: '2020-12-31',
    });
    const expression = '(DSGVO Art32) ODER (DSGVO Art 32) ODER (DSGVO Artikel 32)';

    expect(searchCaseLaw.mock.calls[0]![0]).toMatchObject({ norm: expression });
    expect(expectNoticeReadBack(result)).toBe(
      `norm searched as ${expression} — RIS indexes an article as Art32, Art 32, or Artikel 32, and each spelling matches only entries indexed that way.`,
    );
  });

  it('adds the value as written as a fourth arm when its articles mix spellings', async () => {
    searchCaseLaw.mockResolvedValue(parseSearchResponse(fixture('search-vfgh.json')));
    const result = await runToolContract(risSearchCaseLaw, {
      court: 'vwgh',
      norm: 'Art6 DSGVO UND Art. 7 DSGVO',
      decided_to: '2020-12-31',
    });
    const expression =
      '(Art6 DSGVO UND Art7 DSGVO) ODER (Art 6 DSGVO UND Art 7 DSGVO) ODER (Artikel 6 DSGVO UND Artikel 7 DSGVO) ODER (Art6 DSGVO UND Art. 7 DSGVO)';

    expect(searchCaseLaw.mock.calls[0]![0]).toMatchObject({ norm: expression });
    expect(expectNoticeReadBack(result)).toBe(
      `norm searched as ${expression} — RIS indexes an article as Art6, Art 6, or Artikel 6, and each spelling matches only entries indexed that way.`,
    );
  });

  it('sends a value with no article as written, and adds no notice', async () => {
    searchCaseLaw.mockResolvedValue(parseSearchResponse(fixture('search-vfgh.json')));
    const result = await runToolContract(risSearchCaseLaw, {
      court: 'vwgh',
      norm: 'DSG §1',
      decided_to: '2020-12-31',
    });

    expect(searchCaseLaw.mock.calls[0]![0]).toMatchObject({ norm: 'DSG §1' });
    expect(result.structuredContent).not.toHaveProperty('notice');
  });

  it('puts the expression after the page size and before zero-hit guidance, naming it once', async () => {
    searchCaseLaw.mockResolvedValue(parseSearchResponse(fixture('search-zero-hits.json')));
    const result = await runToolContract(risSearchCaseLaw, {
      court: 'vwgh',
      norm: 'Art. 6 DSGVO',
      page_size: 50,
    });

    expect(expectNoticeReadBack(result)).toBe(
      [
        'page_size 50 served as 20 — this server serves pages of 10 or 20 documents, so page steps through pages of 20.',
        REWRITE,
        'RIS marks no VwGH decisions in this date window as awaiting evaluation.',
        '0 decisions in vwgh. Other courts are separate calls — repeat per court.',
        "norm matched no norms_cited entry under any of the three spellings — run a broader search first and copy the exact string from a result's norms_cited.",
      ].join(' '),
    );
  });

  it('advises dropping the delimiters, not one spelling, when a value sent as written finds nothing', async () => {
    searchCaseLaw.mockResolvedValue(parseSearchResponse(fixture('search-zero-hits.json')));
    const result = await runToolContract(risSearchCaseLaw, {
      court: 'vfgh',
      norm: '(Art 6 DSGVO)',
    });

    expect(searchCaseLaw.mock.calls[0]![0]).toMatchObject({ norm: '(Art 6 DSGVO)' });
    expect(expectNoticeReadBack(result)).toBe(
      [
        '0 decisions in vfgh. Other courts are separate calls — repeat per court.',
        'norm carries ( ) or ", so it was sent as written and each article matched only as spelled — RIS indexes an article as Art6, Art 6, or Artikel 6, and each spelling matches only entries indexed that way. Drop the ( ) and " to search every spelling, or copy the exact string from a result\'s norms_cited.',
      ].join(' '),
    );
  });

  it('answers a reversed window without a request, a rewrite, or a change to the trailer', async () => {
    const result = await runToolContract(risSearchCaseLaw, {
      court: 'vwgh',
      norm: 'Art. 6 DSGVO',
      decided_from: '2026-02-01',
      decided_to: '2026-01-01',
    });
    const notice =
      'decided_from 2026-02-01 is after decided_to 2026-01-01 — a reversed window holds no dates, so nothing matches and RIS was not queried. Retry with the bounds swapped: decided_from 2026-01-01, decided_to 2026-02-01.';

    expect(searchCaseLaw).not.toHaveBeenCalled();
    expect(expectNoticeReadBack(result)).toBe(notice);
    // A notice with nothing to escape keeps the framework's own one-line block quote.
    expect(contentText(result).split('\n').at(-1)).toBe(`> ${notice}`);
  });

  it('escapes the quoted norm in content[], so a CommonMark parse reads back the notice', async () => {
    searchCaseLaw.mockResolvedValue(parseSearchResponse(fixture('search-vfgh.json')));
    const result = await runToolContract(risSearchCaseLaw, {
      court: 'vwgh',
      norm: 'Art. 6 *DSGVO* <b>',
    });

    expect(expectNoticeReadBack(result)).toContain(
      '(Art6 *DSGVO* <b>) ODER (Art 6 *DSGVO* <b>) ODER (Artikel 6 *DSGVO* <b>)',
    );
  });
});

describe('risSearchCaseLaw — enrichment: truncation disclosure', () => {
  // A declared enrichment field, once set via ctx.enrich, is merged into structuredContent
  // AND auto-appended to content[] as the framework's enrichment trailer; getEnrichment(ctx)
  // reads that merged surface, so it stands in for both what structured- and content-only
  // clients receive (matching how ris-track-changes asserts its own truncated field).
  it('sets truncated=true when the total exceeds the current page', async () => {
    // Mirrors issue #3's live case: page 1 of pageSize 10 with far more matches beyond it.
    const base = parseSearchResponse(fixture('search-vfgh.json'));
    searchCaseLaw.mockResolvedValue({ ...base, total: 625, page: 1, pageSize: 10 });
    const ctx = createMockContext({ errors: risSearchCaseLaw.errors });
    const input = risSearchCaseLaw.input.parse({
      court: 'vwgh',
      query: 'Datenschutz',
      page_size: 10,
    });
    await risSearchCaseLaw.handler(input, ctx);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.totalCount).toBe(625);
    expect(enrichment.page).toBe(1);
    expect(enrichment.pageSize).toBe(10);
    expect(enrichment.truncated).toBe(true);
  });

  it('leaves truncated unset when the page holds every match', async () => {
    const base = parseSearchResponse(fixture('search-vfgh.json'));
    // total equals the hits on this single page → nothing exists beyond it.
    searchCaseLaw.mockResolvedValue({ ...base, total: base.hits.length, page: 1, pageSize: 10 });
    const ctx = createMockContext({ errors: risSearchCaseLaw.errors });
    const input = risSearchCaseLaw.input.parse({
      court: 'vwgh',
      query: 'Datenschutz',
      page_size: 10,
    });
    await risSearchCaseLaw.handler(input, ctx);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.totalCount).toBe(base.hits.length);
    expect(enrichment.truncated).toBeUndefined();
  });
});

describe('risSearchCaseLaw — a sort_direction without sort_by (#140)', () => {
  type Args = Parameters<typeof runToolContract<typeof risSearchCaseLaw>>[1];

  const CASES: [args: Args, expected: string][] = [
    [
      { court: 'vfgh' },
      "because it applies only with sort_by — RIS's default order applies. To sort this search, set sort_by to decision_date or case_number.",
    ],
    [
      { court: 'upts' },
      "because it applies only with sort_by — RIS's default order applies. To sort this search, set sort_by to decision_date or case_number.",
    ],
    [
      { court: 'normenliste' },
      "because it applies only with sort_by, which takes no value for court normenliste — RIS's default order applies.",
    ],
  ];

  const call = async (args: Args, payload = 'search-vfgh.json') => {
    searchCaseLaw.mockReset();
    searchCaseLaw.mockResolvedValue(parseSearchResponse(fixture(payload)));
    const result = await runToolContract(risSearchCaseLaw, args);
    return { notice: successNotice(result), params: searchCaseLaw.mock.calls[0]?.[0] };
  };

  it.each(CASES)('discloses the ignored direction: %j', async (args, expected) => {
    const lone = await call({ ...args, sort_direction: 'ascending' });
    expect(lone.notice).toContain(`Ignored sort_direction (ascending) ${expected}`);
    // The first page is the one RIS serves without a direction: the builder sends none on its own.
    expect(buildCaseLawRequest(lone.params)).toEqual(
      buildCaseLawRequest((await call(args)).params),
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

  it.each<[Omit<Args, 'court'>]>([
    [{}],
    [{ sort_by: 'decision_date' }],
    [{ sort_by: 'decision_date', sort_direction: 'ascending' }],
  ])('adds nothing for %j', async (sort) => {
    expect((await call({ court: 'vfgh', ...sort })).notice).not.toContain('sort_direction');
  });
});

describe('risSearchCaseLaw — text filters: "" omitted, whitespace-only rejected (#39, #138)', () => {
  /**
   * Every optional free-text input: [field, the court it applies to, a value, builder key].
   * decision_kind, subject_area, and issuing_body carry values the local reference checks
   * accept verbatim, so the value reaching the service is the value sent.
   */
  const TEXT_FILTERS = [
    ['query', { court: 'vfgh' }, ' Datenschutz ', 'query'],
    ['norm', { court: 'vfgh' }, 'DSG §1', 'norm'],
    ['index', { court: 'vfgh' }, '10/10', 'index'],
    ['case_number', { court: 'vfgh' }, 'G 287/2022', 'caseNumber'],
    ['decision_kind', { court: 'vfgh' }, 'Erkenntnis', 'decisionKind'],
    ['collection_number', { court: 'vfgh' }, '19.632', 'collectionNumber'],
    ['issuing_body', { court: 'dsk' }, 'Datenschutzbehoerde', 'issuingBody'],
    ['court_name', { court: 'justiz' }, 'OLG Wien', 'courtName'],
    ['subject_area', { court: 'justiz' }, 'Datenschutzrecht', 'subjectArea'],
    ['party', { court: 'upts' }, 'ÖVP', 'party'],
    ['subject_law', { court: 'bks' }, 'ORF-Gesetz', 'subjectLaw'],
  ] as const;

  beforeEach(() => {
    searchCaseLaw.mockResolvedValue(parseSearchResponse(fixture('search-zero-hits.json')));
  });

  it.each(TEXT_FILTERS)(
    '%s: a non-blank value reaches RIS unchanged',
    async (field, base, value, key) => {
      const result = await runToolContract(risSearchCaseLaw, { ...base, [field]: value } as never);
      expect(result.isError).not.toBe(true);
      expect(searchCaseLaw).toHaveBeenCalledTimes(1);
      expect(searchCaseLaw.mock.calls[0]![0]).toMatchObject({ [key]: value });
    },
  );

  it.each(TEXT_FILTERS)(
    '%s: "" reads as omitted over runToolContract while direct .safeParse("") still rejects',
    async (field, base, _value, key) => {
      expect(risSearchCaseLaw.input.safeParse({ ...base, [field]: '' }).success).toBe(false);
      const omitted = await runToolContract(risSearchCaseLaw, { ...base } as never);
      const omittedParams = searchCaseLaw.mock.calls[0]![0];
      searchCaseLaw.mockClear();
      const result = await runToolContract(risSearchCaseLaw, { ...base, [field]: '' } as never);
      expect(result.isError).not.toBe(true);
      expect(searchCaseLaw).toHaveBeenCalledTimes(1);
      expect(searchCaseLaw.mock.calls[0]![0]).toEqual(omittedParams);
      expect(searchCaseLaw.mock.calls[0]![0]).not.toHaveProperty(key);
      expect(result.structuredContent).toEqual(omitted.structuredContent);
      expect(contentText(result)).toBe(contentText(omitted));
    },
  );

  it.each(
    TEXT_FILTERS.flatMap((row) => ['   ', '\t\n'].map((blank) => [row[0], blank, row[1]] as const)),
  )('%s: %j is rejected over the wire before any RIS call', async (field, blank, base) => {
    const result = await runToolContract(risSearchCaseLaw, { ...base, [field]: blank } as never);
    expectArgumentRejection(result, [`${field}: `, 'omit the field to leave it unfiltered']);
    expect(searchCaseLaw).not.toHaveBeenCalled();
  });

  it('reads a blank court-conditional filter (court_name: "") as omitted under vfgh, while rejecting whitespace-only', async () => {
    const omitted = await runToolContract(risSearchCaseLaw, { court: 'vfgh' });
    const omittedParams = searchCaseLaw.mock.calls[0]![0];
    searchCaseLaw.mockClear();
    const blank = await runToolContract(risSearchCaseLaw, { court: 'vfgh', court_name: '' });
    expect(blank.isError).not.toBe(true);
    expect(searchCaseLaw).toHaveBeenCalledTimes(1);
    expect(searchCaseLaw.mock.calls[0]![0]).toEqual(omittedParams);
    expect(blank.structuredContent).toEqual(omitted.structuredContent);

    searchCaseLaw.mockClear();
    const ws = await runToolContract(risSearchCaseLaw, { court: 'vfgh', court_name: '   ' });
    expectArgumentRejection(ws, ['court_name: ', 'omit the field to leave it unfiltered']);
    expect(searchCaseLaw).not.toHaveBeenCalled();
  });

  it('combines "" with folded court, active norm filter, and limit alias', async () => {
    const result = await runToolContract(risSearchCaseLaw, {
      court: 'Vfgh' as never,
      limit: 10,
      norm: 'DSG §1',
      query: '',
      state: '',
    } as never);
    expect(result.isError).not.toBe(true);
    expect(searchCaseLaw).toHaveBeenCalledTimes(1);
    expect(searchCaseLaw.mock.calls[0]![0]).toMatchObject({
      court: 'vfgh',
      norm: 'DSG §1',
      pageSize: 10,
    });
    expect(searchCaseLaw.mock.calls[0]![0]).not.toHaveProperty('query');
    expect(searchCaseLaw.mock.calls[0]![0]).not.toHaveProperty('state');
  });

  it('sends none of the text filters when every one is omitted', async () => {
    const result = await runToolContract(risSearchCaseLaw, { court: 'vfgh' });
    expect(result.isError).not.toBe(true);
    const params = searchCaseLaw.mock.calls[0]![0] as Record<string, unknown>;
    for (const [, , , key] of TEXT_FILTERS) expect(params).not.toHaveProperty(key);
    expect(params).toMatchObject({ court: 'vfgh' });
  });
});

describe('risSearchCaseLaw — a filter RIS drops fails, one it honors answers (#137)', () => {
  /** E3591/2025 with query "%": RIS returns both documents of the decision, as it does without it. */
  const PERCENT = parseSearchResponse(fixture('search-vfgh-e3591-2025-percent.json'));
  /** Every one of the 37 Upts decisions, which all hold §. */
  const SECTION_SIGN = parseSearchResponse(fixture('search-upts-section-sign.json'));
  const BOTH_TYPES = {
    'Dokumenttyp.SucheInEntscheidungstexten': 'true',
    'Dokumenttyp.SucheInRechtssaetzen': 'true',
  };

  /** Answer each search with `page` at the total `totalOf` gives the RIS parameters it builds. */
  const answer = (page: RisSearchResult, totalOf: TotalOf) =>
    answerByTotal<CaseLawSearchParams>(searchCaseLaw, buildCaseLawRequest, page, totalOf);

  it('returns both documents of E3591/2025 for query "%", which RIS honors', async () => {
    const requests = answer(PERCENT, (sent) => (sent['Suchworte'] === '%' ? PERCENT.total : 0));
    const result = await runToolContract(risSearchCaseLaw, {
      case_number: 'E3591/2025',
      court: 'vfgh',
      query: '%',
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ totalCount: 2 });
    expect(result.structuredContent).not.toHaveProperty('notice');
    expect((result.structuredContent as { results: unknown[] }).results).toHaveLength(2);
    expect(requests).toEqual([
      { Applikation: 'Vfgh', ...BOTH_TYPES, Geschaeftszahl: 'E3591/2025', Suchworte: '%' },
      {
        Applikation: 'Vfgh',
        ...BOTH_TYPES,
        ...PAGE_ONE,
        Geschaeftszahl: 'E3591/2025',
        Suchworte: '(%) NICHT (%)',
      },
    ]);
    // Both requests of the call run on one search budget.
    expectSharedBudget(searchCaseLaw);
  });

  it('returns all 37 upts decisions for query "§", which every one of them holds', async () => {
    answer(SECTION_SIGN, (sent) => (sent['Suchworte'] === '§' ? SECTION_SIGN.total : 0));
    const result = await runToolContract(risSearchCaseLaw, { court: 'upts', query: '§' });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ totalCount: 37 });
    expect(contentText(result)).toContain('UPTS_20261103_2026_0_495_016_UPTS_KPÖ');
  });

  it('rejects a dropped query on both surfaces, naming it and how to recover', async () => {
    answer(PERCENT, () => 137);
    const result = await runToolContract(risSearchCaseLaw, { court: 'vfgh', query: '数据保护' });
    expect(result.isError).toBe(true);
    const message =
      'RIS dropped query "数据保护": the search matched 137 documents, and still 137 when told to leave out everything query matches. Omit query to search unfiltered.';
    const { error } = result.structuredContent as { error: WireError };
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: {
        reason: 'invalid_query',
        recovery: { hint: 'Change or drop query, as the message describes.' },
      },
      message,
    });
    expect(readCommonMark(contentText(result))).toContain(message);
  });

  it('keeps the call’s document type in both totals, and says so', async () => {
    const requests = answer(PERCENT, (sent) => ('EntscheidungsdatumVon' in sent ? 41 : 33_108));
    const error = await contractError(risSearchCaseLaw, {
      case_number: '!!!',
      court: 'vfgh',
      decided_from: '2026-09-01',
      decision_type: 'headnote',
      page: 2,
    });
    expect(requests.slice(1)).toEqual([
      { Applikation: 'Vfgh', 'Dokumenttyp.SucheInRechtssaetzen': 'true', ...PAGE_ONE },
      {
        Applikation: 'Vfgh',
        'Dokumenttyp.SucheInRechtssaetzen': 'true',
        ...PAGE_ONE,
        Geschaeftszahl: '!!!',
      },
    ]);
    expect(error.message).toBe(
      'case_number "!!!" excludes nothing: RIS returns 33108 documents of vfgh (decision_type headnote) with it and 33108 without it. Omit case_number to search unfiltered.',
    );
  });

  it.each([
    ['norm', 'vwgh'],
    ['index', 'vwgh'],
    ['case_number', 'upts'],
    ['collection_number', 'vfgh'],
    ['court_name', 'justiz'],
    ['party', 'upts'],
    ['issuing_body', 'verg'],
    ['subject_law', 'bks'],
  ] as const)('checks %s alone on %s and names it', async (field, court) => {
    const requests = answer(PERCENT, () => 500);
    const error = await contractError(risSearchCaseLaw, { court, [field]: '!!!' });
    expect(requests).toHaveLength(3);
    expect(error.data).toMatchObject({ reason: 'invalid_query' });
    expect(error.message).toBe(
      `${field} "!!!" excludes nothing: RIS returns 500 documents of ${court} with it and 500 without it. Omit ${field} to search unfiltered.`,
    );
  });

  it('answers with a notice naming the filter when its check fails', async () => {
    searchCaseLaw
      .mockResolvedValueOnce(PERCENT)
      .mockRejectedValue(timeout('fetch GET https://data.bka.gv.at timed out.', {}));
    const result = await runToolContract(risSearchCaseLaw, {
      case_number: '!!!',
      court: 'vfgh',
      page_size: 5,
    });
    expectUnansweredCheck(result, 'case_number', 2);
  });

  it('sends one request for a filter with a letter or digit, and for a symbol with no hits', async () => {
    const requests = answer(PERCENT, (sent) => (sent['Norm'] === 'DSG §1' ? 2 : 0));
    await runToolContract(risSearchCaseLaw, { court: 'vfgh', norm: 'DSG §1' });
    expect(requests).toHaveLength(1);
    const result = await runToolContract(risSearchCaseLaw, { court: 'vfgh', norm: '%' });
    expect(requests).toHaveLength(2);
    expect((result.structuredContent as { notice: string }).notice).toMatch(
      /^0 decisions in vfgh/u,
    );
  });
});

describe('risSearchCaseLaw — record mapping and format() parity', () => {
  it('normalizes an array Geschäftszahl into multiple case_numbers, all rendered in format()', async () => {
    searchCaseLaw.mockResolvedValue(parseSearchResponse(fixture('search-gz-array.json')));
    const ctx = createMockContext({ errors: risSearchCaseLaw.errors });
    const input = risSearchCaseLaw.input.parse({ court: 'vfgh' });
    const result = await risSearchCaseLaw.handler(input, ctx);
    const record = result.results[0]!;
    expect(record.case_numbers.length).toBeGreaterThan(1);
    expect(record.case_numbers[0]).toBe('E33/2026 ua');
    const text = (risSearchCaseLaw.format!(result)[0] as { type: 'text'; text: string }).text;
    for (const gz of record.case_numbers) expect(text).toContain(gz);
  });

  it('asks RIS for both document types by default, through the real service (#62)', async () => {
    // RIS serves Rechtssätze only on vfgh, vwgh, and justiz unless a Dokumenttyp flag is set,
    // so the default decision_type: all has to reach the wire as both flags.
    const actual = await vi.importActual<typeof import('@/services/ris/ris-service.js')>(
      '@/services/ris/ris-service.js',
    );
    const realService = new actual.RisService('ris-austria-mcp-server/test');
    const fetchMock = vi.fn((_url: unknown) =>
      Promise.resolve(new Response(JSON.stringify(fixture('search-zero-hits.json')))),
    );
    vi.stubGlobal('fetch', fetchMock);
    searchCaseLaw.mockImplementation((params, ctx) => realService.searchCaseLaw(params, ctx));

    const result = await runToolContract(risSearchCaseLaw, {
      court: 'vfgh',
      decided_from: '2026-09-01',
      decided_to: '2026-09-30',
    });
    vi.unstubAllGlobals();

    expect(result.isError).not.toBe(true);
    const url = new URL(String(fetchMock.mock.calls[0]![0]));
    expect(url.searchParams.get('Applikation')).toBe('Vfgh');
    expect(url.searchParams.get('Dokumenttyp.SucheInRechtssaetzen')).toBe('true');
    expect(url.searchParams.get('Dokumenttyp.SucheInEntscheidungstexten')).toBe('true');
  });

  it('returns a joined Justiz headnote as one case number per element, on both surfaces (#53)', async () => {
    searchCaseLaw.mockResolvedValue(parseSearchResponse(fixture('search-justiz-gz-joined.json')));
    const result = await runToolContract(risSearchCaseLaw, {
      court: 'justiz',
      case_number: '6Ob236/23h',
    });
    expect(result.isError).not.toBe(true);
    const [record] = (result.structuredContent as { results: CaseLawRecord[] }).results;
    expect(record!.case_numbers).toHaveLength(52);
    expect(record!.case_numbers[0]).toBe('1Ob948/52');
    expect(record!.case_numbers).toEqual(expect.arrayContaining(['6Ob236/23h', '3Ob761/53']));
    expect(contentText(result)).toContain(
      '## 1Ob948/52, 2Ob398/53, 3Ob760/53, 3Ob761/53, 3Ob15/54,',
    );
  });

  it('renders every populated field for a multi-hit result', async () => {
    searchCaseLaw.mockResolvedValue(parseSearchResponse(fixture('search-vfgh.json')));
    const ctx = createMockContext({ errors: risSearchCaseLaw.errors });
    const input = risSearchCaseLaw.input.parse({ court: 'vfgh' });
    const result = await risSearchCaseLaw.handler(input, ctx);
    expect(result.results).toHaveLength(2);
    // Read as CommonMark: a live cited norm ends in a space, which the escaper writes as `&#32;`.
    const text = readCommonMark(
      (risSearchCaseLaw.format!(result)[0] as { type: 'text'; text: string }).text,
    );
    for (const record of result.results) {
      expect(text).toContain(record.document_number);
      expect(text).toContain(record.court);
      for (const gz of record.case_numbers) expect(text).toContain(gz);
      if (record.decision_date !== undefined) expect(text).toContain(record.decision_date);
      if (record.decision_type !== undefined) expect(text).toContain(record.decision_type);
      if (record.decision_kind !== undefined) expect(text).toContain(record.decision_kind);
      if (record.ecli !== undefined) expect(text).toContain(record.ecli);
      if (record.keywords !== undefined) expect(text).toContain(record.keywords);
      if (record.guiding_principle !== undefined) expect(text).toContain(record.guiding_principle);
      for (const norm of record.norms_cited) expect(text).toContain(norm);
    }
  });

  it('identifies a normenliste hit by the law it indexes, on both surfaces (#19)', async () => {
    // The whole payload of a norm-index record used to fall outside the schema, so a search
    // returned bare NL… numbers with empty case_numbers and empty norms_cited — nothing that
    // says which law was matched without a ris_get_document call per hit.
    searchCaseLaw.mockResolvedValue(parseSearchResponse(fixture('search-normenliste-dsg.json')));
    const ctx = createMockContext({ errors: risSearchCaseLaw.errors });
    const input = risSearchCaseLaw.input.parse({
      court: 'normenliste',
      query: 'DSG',
      page_size: 10,
    });
    const result = await risSearchCaseLaw.handler(input, ctx);
    const record = result.results[0]!;
    expect(record.document_number).toBe('NL00001301');
    expect(record.norm_index).toEqual({
      abbreviation: 'DSG 2000',
      reference: 'BGBl I 165/1999 BGBl. I Nr. 165/1999',
      title: expect.stringContaining('Bundesgesetz über den Schutz personenbezogener Daten'),
      type: 'BG',
    });
    expect(record.indexes).toEqual(['10/10 Datenschutz']);
    expect(record.note).toContain('nunmehr DSG');

    const text = (risSearchCaseLaw.format!(result)[0] as { type: 'text'; text: string }).text;
    expect(text).toContain('**Norm:** DSG 2000');
    expect(text).toContain('**Norm type:** BG');
    expect(text).toContain('**Promulgated:** BGBl I 165/1999');
    expect(text).toContain('**Law:** Bundesgesetz über den Schutz personenbezogener Daten');
    expect(text).toContain('**Index:** 10/10 Datenschutz');
    expect(text).toContain('**Note:** Umbenennungsnorm');
    // The second law of the page is identified too — its VwGH short form, not the long one.
    expect(text).toContain('**Norm:** DSG 1978');
  });

  it.each([
    ['search-vfgh.json', 'vfgh'],
    // A Justiz decision text carries a Fundstelle — the journals reporting it, not a law (#115).
    ['search-justiz-6ob236-23h-both.json', 'justiz'],
  ] as const)('leaves norm_index absent for a deciding court: %s', async (name, court) => {
    // Its presence is the marker separating a norm-index record from a decision — the
    // sixteen deciding courts must never carry it.
    searchCaseLaw.mockResolvedValue(parseSearchResponse(fixture(name)));
    const ctx = createMockContext({ errors: risSearchCaseLaw.errors });
    const input = risSearchCaseLaw.input.parse({ court });
    const result = await risSearchCaseLaw.handler(input, ctx);
    expect(result.results.length).toBeGreaterThan(0);
    for (const record of result.results) expect(record.norm_index).toBeUndefined();
  });

  it('surfaces indexes and state on a state administrative court, on both surfaces (#22)', async () => {
    searchCaseLaw.mockResolvedValue(parseSearchResponse(fixture('search-lvwg-tirol.json')));
    const ctx = createMockContext({ errors: risSearchCaseLaw.errors });
    const input = risSearchCaseLaw.input.parse({ court: 'lvwg', state: 'tirol' });
    const result = await risSearchCaseLaw.handler(input, ctx);
    const text = (risSearchCaseLaw.format!(result)[0] as { type: 'text'; text: string }).text;
    expect(text).toContain('**State:** Tirol');
    for (const record of result.results) {
      expect(record.state).toBe('Tirol');
      expect(record.indexes.length).toBeGreaterThan(0);
      for (const index of record.indexes) expect(text).toContain(index);
    }
    // The three-entry record proves the array shape survives to the rendered line.
    expect(result.results[1]!.indexes).toHaveLength(3);
    expect(text).toContain('**Index:** 10/01 Bundes-Verfassungsgesetz (B-VG); 10/10 Datenschutz;');
  });

  it('surfaces the guiding principle (Leitsatz) from a VfGH Rechtssatz and renders it', async () => {
    searchCaseLaw.mockResolvedValue(parseSearchResponse(fixture('search-vfgh.json')));
    const ctx = createMockContext({ errors: risSearchCaseLaw.errors });
    const input = risSearchCaseLaw.input.parse({ court: 'vfgh' });
    const result = await risSearchCaseLaw.handler(input, ctx);
    const withPrinciple = result.results.find((r) => r.guiding_principle !== undefined);
    expect(withPrinciple, 'a VfGH hit should surface guiding_principle (Leitsatz)').toBeDefined();
    const text = (risSearchCaseLaw.format!(result)[0] as { type: 'text'; text: string }).text;
    expect(text).toContain('**Guiding principle:**');
    expect(text).toContain(withPrinciple!.guiding_principle!);
  });
});

describe('risSearchCaseLaw — GBK metadata (#134)', () => {
  it('preserves a spaced ground and multiline conduct on both response surfaces', async () => {
    const conduct =
      'Belästigung *und* Benachteiligung\nbei der Begründung des Arbeitsverhältnisses';
    searchCaseLaw.mockResolvedValue(
      parseSearchResponse({
        OgdSearchResult: {
          OgdDocumentResults: {
            Hits: { '#text': '1', '@pageNumber': '1', '@pageSize': '20' },
            OgdDocumentReference: {
              Data: {
                Metadaten: {
                  Technisch: {
                    ID: 'GBK_TEST',
                    Applikation: 'Gbk',
                    Organ: 'Gleichbehandlungskommission',
                  },
                  Judikatur: {
                    Gbk: {
                      Kommission: 'Gleichbehandlungskommission',
                      Senat: ' III ',
                      Diskriminierungsgrund: ' Ethnische Zugehörigkeit ',
                      Diskriminierungstatbestand:
                        ' Belästigung *und* Benachteiligung\r\nbei der Begründung des Arbeitsverhältnisses ',
                    },
                  },
                },
              },
            },
          },
        },
      }),
    );
    const result = await runToolContract(risSearchCaseLaw, { court: 'gbk' });
    expect(risSearchCaseLaw.output.parse(result.structuredContent).results).toMatchObject([
      {
        court: 'Gbk',
        organ: 'Gleichbehandlungskommission',
        senate: 'III',
        discrimination_ground: 'Ethnische Zugehörigkeit',
        discrimination_conduct: conduct,
      },
    ]);
    const text = readCommonMark(contentText(result));
    expect(text).toContain('⟨strong⟩Senate:⟨/strong⟩ III');
    expect(text).toContain('⟨strong⟩Discrimination ground:⟨/strong⟩ Ethnische Zugehörigkeit');
    expect(text).toContain(conduct);
  });
});

describe('risSearchCaseLaw — Rechtssatz numbers and legal areas on Justiz records (#104)', () => {
  async function callWire(page: unknown, input: Record<string, unknown>) {
    searchCaseLaw.mockResolvedValue(page);
    const result = await runToolContract(risSearchCaseLaw, input as never);
    expect(result.isError).not.toBe(true);
    const { results } = risSearchCaseLaw.output.parse(result.structuredContent);
    const blocks = contentText(result).split('\n\n');
    const blockFor = (documentNumber: string) =>
      blocks.find((block) => block.includes(`**Document:** ${documentNumber}`)) ?? '';
    return { blockFor, byId: new Map(results.map((r) => [r.document_number, r])), result, results };
  }

  it('carries rechtssatz_numbers on a headnote and legal_areas on headnote and text, on both surfaces', async () => {
    const { blockFor, byId } = await callWire(
      parseSearchResponse(fixture('search-justiz-6ob236-23h-both.json')),
      { court: 'justiz', case_number: '6Ob236/23h' },
    );
    const headnote = 'JJR_19521210_OGH0002_0010OB00948_5200000_001';
    expect(byId.get(headnote)).toMatchObject({
      decision_type: 'Rechtssatz',
      legal_areas: ['Zivilrecht'],
      rechtssatz_numbers: ['RS0045485'],
    });
    expect(blockFor(headnote)).toContain('**Rechtssatz numbers:** RS0045485');
    expect(blockFor(headnote)).toContain('**Legal areas:** Zivilrecht');

    const text = 'JJT_20240221_OGH0002_0060OB00236_23H0000_000';
    expect(byId.get(text)).toMatchObject({ decision_type: 'Text', legal_areas: ['Zivilrecht'] });
    expect(byId.get(text)).not.toHaveProperty('rechtssatz_numbers');
    expect(blockFor(text)).toContain('**Legal areas:** Zivilrecht');
    expect(blockFor(text)).not.toContain('**Rechtssatz numbers:**');
  });

  // An LVwG headnote's Rechtssatznummern holds its ordinal within the decision ("12"), which no
  // decision cites it by.
  it('adds neither field to another court’s records, though its headnote carries Rechtssatznummern', async () => {
    const page = fixture('search-lvwg-rechtssatz.json');
    expect(JSON.stringify(page)).toContain('"Rechtssatznummern":{"item":"12"}');
    const { result, results } = await callWire(parseSearchResponse(page), { court: 'lvwg' });
    expect(results.map((record) => record.decision_type)).toEqual(['Rechtssatz', 'Text']);
    for (const record of results) {
      expect(record).not.toHaveProperty('rechtssatz_numbers');
      expect(record).not.toHaveProperty('legal_areas');
    }
    expect(contentText(result)).not.toMatch(/\*\*(?:Rechtssatz numbers|Legal areas):\*\*/u);
  });

  it('renders each field on its own, and every value of a list', async () => {
    const hit = parseSearchResponse(fixture('search-justiz-gz-joined.json')).hits[0]!;
    const md = hit.metadata as RisJudikaturMetadata;
    const { blockFor } = await callWire(
      {
        hits: [
          {
            ...hit,
            documentNumber: 'JJR_NUMBERS_ONLY',
            metadata: { ...md, legalAreas: [], rechtssatzNumbers: ['RS0045485', 'RS0045486'] },
          },
          {
            ...hit,
            documentNumber: 'JJR_AREAS_ONLY',
            metadata: {
              ...md,
              legalAreas: ['Zivilrecht', 'Strafrecht'],
              rechtssatzNumbers: undefined,
            },
          },
        ],
        page: 1,
        pageSize: 20,
        total: 2,
      },
      { court: 'justiz' },
    );
    expect(blockFor('JJR_NUMBERS_ONLY')).toContain('**Rechtssatz numbers:** RS0045485, RS0045486');
    expect(blockFor('JJR_NUMBERS_ONLY')).not.toContain('**Legal areas:**');
    expect(blockFor('JJR_AREAS_ONLY')).toContain('**Legal areas:** Zivilrecht, Strafrecht');
    expect(blockFor('JJR_AREAS_ONLY')).not.toContain('**Rechtssatz numbers:**');
  });

  it('reads back hostile-shaped Rechtssatz numbers and legal areas verbatim', async () => {
    const hit = parseSearchResponse(fixture('search-justiz-gz-joined.json')).hits[0]!;
    const { result, results } = await callWire(
      { hits: [hostileHit(hit, 0, {})], page: 1, pageSize: 20, total: 1 },
      { court: 'justiz' },
    );
    expect(results[0]!.rechtssatz_numbers?.length).toBeGreaterThan(0);
    expect(results[0]!.legal_areas?.length).toBeGreaterThan(0);
    expectReadBack(result, results);
  });
});

describe('risSearchCaseLaw — where a Justiz decision is reported, and its subject areas (#115, #116)', () => {
  const TEXT = 'JJT_20240221_OGH0002_0060OB00236_23H0000_000';
  const FUNDSTELLE =
    'ZIIR 2024,249 (Thiele) = RZ 2024/10 S 146 (Spenling) - RZ 2024,146 (Spenling) = ZVR 2025/62 S 119 (Danzl, Rechtsprechungsübersicht) - ZVR 2025,119 (Danzl, Rechtsprechungsübersicht) = SZ 2024/16';
  const SUBJECT_AREAS = ['Datenschutzrecht', 'Persönlichkeitsschutzrecht', 'Zivilverfahrensrecht'];

  async function callWire(page: unknown, input: Record<string, unknown>) {
    searchCaseLaw.mockResolvedValue(page);
    const result = await runToolContract(risSearchCaseLaw, input as never);
    expect(result.isError).not.toBe(true);
    const { results } = risSearchCaseLaw.output.parse(result.structuredContent);
    const blocks = contentText(result).split('\n\n');
    const blockFor = (documentNumber: string) =>
      blocks.find((block) => block.includes(`**Document:** ${documentNumber}`)) ?? '';
    return { blockFor, byId: new Map(results.map((r) => [r.document_number, r])), result, results };
  }

  it('carries reported_in and subject_areas on the decision text, and no norm_index, on both surfaces', async () => {
    const { blockFor, byId } = await callWire(
      parseSearchResponse(fixture('search-justiz-6ob236-23h-both.json')),
      { court: 'justiz', case_number: '6Ob236/23h' },
    );
    const record = byId.get(TEXT)!;
    expect(record).toMatchObject({
      decision_type: 'Text',
      reported_in: FUNDSTELLE,
      subject_areas: SUBJECT_AREAS,
    });
    expect(record).not.toHaveProperty('norm_index');

    const block = blockFor(TEXT);
    expect(readCommonMark(block)).toContain(`⟨strong⟩Reported in:⟨/strong⟩ ${FUNDSTELLE}\n`);
    expect(block).toContain(`**Subject areas:** ${SUBJECT_AREAS.join(', ')}`);
    expect(block).toContain('**Legal areas:** Zivilrecht | **Subject areas:**');
    expect(block).not.toContain('**Promulgated:**');
  });

  it('adds neither field to a headnote, which RIS sends without Fundstelle or Fachgebiete', async () => {
    const { result, results } = await callWire(
      parseSearchResponse(fixture('search-justiz-6ob236-23h-both.json')),
      { court: 'justiz', case_number: '6Ob236/23h' },
    );
    const headnotes = results.filter((record) => record.decision_type === 'Rechtssatz');
    expect(headnotes).toHaveLength(5);
    for (const record of headnotes) {
      expect(record).not.toHaveProperty('reported_in');
      expect(record).not.toHaveProperty('subject_areas');
    }
    expect(contentText(result).match(/\*\*Reported in:\*\*/gu)).toHaveLength(1);
    expect(contentText(result).match(/\*\*Subject areas:\*\*/gu)).toHaveLength(1);
  });

  it('keeps norm_index and its Promulgated line on a normenliste law, which carries neither field', async () => {
    const { blockFor, byId } = await callWire(
      parseSearchResponse(fixture('search-normenliste-dsg.json')),
      { court: 'normenliste', query: 'DSG' },
    );
    const law = byId.get('NL00001301')!;
    expect(law.norm_index).toEqual({
      abbreviation: 'DSG 2000',
      reference: 'BGBl I 165/1999 BGBl. I Nr. 165/1999',
      title: expect.stringContaining('Bundesgesetz über den Schutz personenbezogener Daten'),
      type: 'BG',
    });
    expect(law).not.toHaveProperty('reported_in');
    expect(law).not.toHaveProperty('subject_areas');
    expect(blockFor('NL00001301')).toContain('**Promulgated:** BGBl I 165/1999');
    expect(blockFor('NL00001301')).not.toMatch(/\*\*(?:Reported in|Subject areas):\*\*/u);
  });

  it.each([
    ['search-vfgh.json', 'vfgh'],
    ['search-lvwg-rechtssatz.json', 'lvwg'],
  ] as const)('adds neither field to a %s record', async (name, court) => {
    const { result, results } = await callWire(parseSearchResponse(fixture(name)), { court });
    expect(results.length).toBeGreaterThan(0);
    for (const record of results) {
      expect(record).not.toHaveProperty('reported_in');
      expect(record).not.toHaveProperty('subject_areas');
    }
    expect(contentText(result)).not.toMatch(/\*\*(?:Reported in|Subject areas):\*\*/u);
  });

  it('reads back hostile-shaped reported_in and subject_areas verbatim', async () => {
    const hit = parseSearchResponse(fixture('search-justiz-6ob236-23h-both.json')).hits.find(
      (h) => h.documentNumber === TEXT,
    )!;
    const { result, results } = await callWire(
      { hits: [hostileHit(hit, 0, {})], page: 1, pageSize: 20, total: 1 },
      { court: 'justiz' },
    );
    expect(results[0]!.reported_in).toBeDefined();
    expect(results[0]!.reported_in).not.toBe(FUNDSTELLE);
    expect(results[0]!.subject_areas).toHaveLength(3);
    expectReadBack(result, results);
  });

  it('advertises both as optional record properties, leaving the required set unchanged', () => {
    const schema = z.toJSONSchema(risSearchCaseLaw.output, { io: 'output' }) as unknown as {
      properties: {
        results: { items: { properties: Record<string, unknown>; required: string[] } };
      };
    };
    const record = schema.properties.results.items;
    expect(record.required).toEqual([
      'document_number',
      'court',
      'case_numbers',
      'norms_cited',
      'indexes',
      'content_urls',
    ]);
    expect(record.properties.reported_in).toMatchObject({ type: 'string' });
    expect(record.properties.subject_areas).toMatchObject({
      type: 'array',
      items: { type: 'string' },
    });
  });
});

describe('risSearchCaseLaw — the Justiz subject_area and decision_kind filters (#116)', () => {
  beforeEach(() => {
    searchCaseLaw.mockResolvedValue(parseSearchResponse(fixture('search-zero-hits.json')));
  });

  it.each(['subject_area', 'decision_kind'] as const)(
    'describes %s as filtering Justiz decision texts, not as unpopulated',
    (field) => {
      const description = risSearchCaseLaw.input.shape[field].description ?? '';
      expect(description).not.toMatch(/not yet populated|no tagged documents|0 hits|2026-07-05/u);
      expect(description).toContain(
        'RIS tags decision texts only, mostly those decided from 2023 on, and no headnotes',
      );
      expect(description).toContain('query or norm');
    },
  );

  it('sends the spelling RIS tags lawyers’ professional law with, verbatim', async () => {
    const value = 'Standes- und Disziplinarrecht der Anwälte';
    const result = await runToolContract(risSearchCaseLaw, {
      court: 'justiz',
      subject_area: value,
    });
    expect(result.isError).not.toBe(true);
    expect(searchCaseLaw.mock.calls[0]![0]).toMatchObject({ subjectArea: value });
  });

  it('sends the handbook’s “für Anwälte” spelling, which RIS tags nothing with, as the “der” one', async () => {
    const result = await runToolContract(risSearchCaseLaw, {
      court: 'justiz',
      subject_area: 'Standes- und Disziplinarrecht für Anwälte',
    });
    expect(result.isError).not.toBe(true);
    expect(searchCaseLaw.mock.calls[0]![0]).toMatchObject({
      subjectArea: 'Standes- und Disziplinarrecht der Anwälte',
    });
  });
});

describe('risSearchCaseLaw — the VwGH Rechtssatz ordinal on VwGH headnotes (#113)', () => {
  async function callWire(page: unknown, input: Record<string, unknown>) {
    searchCaseLaw.mockResolvedValue(page);
    const result = await runToolContract(risSearchCaseLaw, input as never);
    expect(result.isError).not.toBe(true);
    const { results } = risSearchCaseLaw.output.parse(result.structuredContent);
    const blocks = contentText(result).split('\n\n');
    const blockFor = (documentNumber: string) =>
      blocks.find((block) => block.includes(`**Document:** ${documentNumber}`)) ?? '';
    return { blockFor, byId: new Map(results.map((r) => [r.document_number, r])), result, results };
  }

  it('carries rechtssatz_ordinal on each VwGH Rechtssatz, and none on the decision text, on both surfaces', async () => {
    const { blockFor, byId } = await callWire(
      parseSearchResponse(fixture('search-vwgh-ra-2025-07-0289-both.json')),
      { court: 'vwgh', case_number: 'Ra 2025/07/0289' },
    );
    for (const [documentNumber, ordinal] of [
      ['JWR_2025070289_20260921L01', '1'],
      ['JWR_2025070289_20260921L04', '4'],
    ] as const) {
      expect(byId.get(documentNumber)).toMatchObject({
        decision_type: 'Rechtssatz',
        rechtssatz_ordinal: ordinal,
      });
      expect(blockFor(documentNumber)).toContain(`**Rechtssatz ordinal:** ${ordinal}`);
    }
    const text = 'JWT_2025070289_20260921L00';
    expect(byId.get(text)).toMatchObject({ decision_type: 'Text' });
    expect(byId.get(text)).not.toHaveProperty('rechtssatz_ordinal');
    expect(blockFor(text)).not.toContain('**Rechtssatz ordinal:**');
  });

  it('adds no ordinal to Justiz or LVwG records', async () => {
    for (const [name, court] of [
      ['search-justiz-6ob236-23h-both.json', 'justiz'],
      ['search-lvwg-rechtssatz.json', 'lvwg'],
    ] as const) {
      const { result, results } = await callWire(parseSearchResponse(fixture(name)), { court });
      expect(results.length).toBeGreaterThan(0);
      for (const record of results) expect(record).not.toHaveProperty('rechtssatz_ordinal');
      expect(contentText(result)).not.toContain('**Rechtssatz ordinal:**');
    }
  });

  it('reads back a hostile-shaped ordinal verbatim', async () => {
    const hit = parseSearchResponse(fixture('search-vwgh-ra-2025-07-0289-both.json')).hits.find(
      (h) => h.documentNumber === 'JWR_2025070289_20260921L03',
    )!;
    const { result, results } = await callWire(
      { hits: [hostileHit(hit, 0, {})], page: 1, pageSize: 20, total: 1 },
      { court: 'vwgh' },
    );
    expect(results[0]!.rechtssatz_ordinal).toBeDefined();
    expect(results[0]!.rechtssatz_ordinal).not.toBe('3');
    expectReadBack(result, results);
  });
});

describe('risSearchCaseLaw — include_decisions on headnotes (#142)', () => {
  const URL_OF = (documentNumber: string, application = 'Justiz') =>
    `https://ogd.ris.bka.gv.at/Dokument.wxe?Abfrage=${application}&Dokumentnummer=${documentNumber}`;

  async function search(name: string, args: Record<string, unknown> = {}) {
    searchCaseLaw.mockResolvedValue(parseSearchResponse(fixture(name)));
    const result = await runToolContract(risSearchCaseLaw, { court: 'justiz', ...args });
    expect(result.isError).not.toBe(true);
    return { result, ...risSearchCaseLaw.output.parse(result.structuredContent) };
  }

  it('returns each decision of RS0133704 with its own annotation, on both surfaces', async () => {
    const { result, results } = await search('search-justiz-rs0133704.json', {
      include_decisions: true,
    });
    expect(results[0]!.decisions).toEqual([
      {
        annotation: 'Veröff: SZ 2021/59',
        case_number: '6 Ob 56/21k',
        court_name: 'OGH',
        decision_date: '2021-06-23',
        document_url: URL_OF('JJT_20210623_OGH0002_0060OB00056_21K0000_000'),
      },
      {
        annotation: expect.stringMatching(/^Beisatz: Hier: .*\(T1\)$/u),
        case_number: '6 Ob 113/24x',
        court_name: 'OGH',
        decision_date: '2025-07-03',
        decision_kind: 'Ordentliche Erledigung (Sachentscheidung)',
        document_url: URL_OF('JJT_20250703_OGH0002_0060OB00113_24X0000_000'),
      },
    ]);
    expectReadBack(result, results, { bulletLists: 1 });
    const items = readFormatBlock(result).text.split('⟨list_item_open⟩').slice(1);
    expect(items).toHaveLength(2);
    expect(items[0]).toContain('6 Ob 56/21k');
    expect(items[0]).not.toContain('(T1)');
    expect(items[1]).toContain('6 Ob 113/24x');
    expect(items[1]).toContain('(T1)');
  });

  it('returns all 44 decisions of a long headnote', async () => {
    const { result, results } = await search('search-justiz-gz-joined.json', {
      include_decisions: true,
    });
    const record = results.find(
      ({ document_number }) => document_number === 'JJR_19521210_OGH0002_0010OB00948_5200000_001',
    )!;
    expect(record.decisions).toHaveLength(44);
    expectReadBack(result, results, {
      bulletLists: results.filter(({ decisions }) => decisions !== undefined).length,
    });
  });

  it('returns a Verg headnote’s decision, sent as a single object, as a list of one', async () => {
    const { results } = await search('search-verg-headnote.json', {
      court: 'verg',
      include_decisions: true,
    });
    expect(results[0]!.decisions).toEqual([
      {
        case_number: 'N/0099-BVA/05/2013-EV11',
        court_name: 'Bundesvergabeamt',
        decision_date: '2013-10-18',
        decision_kind: 'Bescheid',
        document_url: URL_OF('VERGT_20131018_N_0099_BVA_05_2013_EV11_00', 'Verg'),
      },
    ]);
  });

  it('adds no decisions to a decision text or to a headnote that lists none', async () => {
    const mixed = await search('search-justiz-6ob236-23h-both.json', { include_decisions: true });
    for (const { decision_type, decisions } of mixed.results) {
      expect(decisions !== undefined).toBe(decision_type === 'Rechtssatz');
    }
    expect(new Set(mixed.results.map(({ decision_type }) => decision_type))).toEqual(
      new Set(['Rechtssatz', 'Text']),
    );
    const empty = await search('search-justiz-rs0103570-no-decisions.json', {
      include_decisions: true,
    });
    expect(empty.results).toHaveLength(1);
    expect(empty.results[0]).not.toHaveProperty('decisions');
  });

  it.each([[{}], [{ include_decisions: false }]])(
    'leaves the record as it is without the flag (%j)',
    async (args) => {
      const plain = await search('search-justiz-rs0133704.json', args);
      expect(plain.results[0]).not.toHaveProperty('decisions');
      expect(contentText(plain.result)).not.toContain('Decisions:');
      const full = await search('search-justiz-rs0133704.json', { include_decisions: true });
      const { decisions, ...rest } = full.results[0]!;
      expect(decisions).toHaveLength(2);
      expect(plain.results[0]).toEqual(rest);
      expect(contentText(full.result).startsWith(contentText(plain.result).split('\n\n')[0]!)).toBe(
        true,
      );
    },
  );

  it('reads back Markdown-active text in every field of a decision', async () => {
    const [hit] = parseSearchResponse(fixture('search-justiz-rs0133704.json')).hits;
    const decisions = Object.values(HOSTILE_TEXT).map((text) => ({
      annotation: text,
      caseNumber: text,
      courtName: text,
      decisionDate: text,
      decisionKind: text,
      documentUrl: 'https://ogd.ris.bka.gv.at/Dokument.wxe?Abfrage=Justiz&Dokumentnummer=J_(X)_*Y*',
    }));
    searchCaseLaw.mockResolvedValue({
      hits: [{ ...hit!, metadata: { ...hit!.metadata, decisions } }],
      page: 1,
      pageSize: 20,
      total: 1,
    });
    const result = await runToolContract(risSearchCaseLaw, {
      court: 'justiz',
      include_decisions: true,
    });
    const { results } = risSearchCaseLaw.output.parse(result.structuredContent);
    expect(results[0]!.decisions).toHaveLength(decisions.length);
    expectReadBack(result, results, { bulletLists: 1 });
  });

  it('renders a decision that carries only its case number', async () => {
    const [hit] = parseSearchResponse(fixture('search-justiz-rs0133704.json')).hits;
    searchCaseLaw.mockResolvedValue({
      hits: [
        { ...hit!, metadata: { ...hit!.metadata, decisions: [{ caseNumber: '5 Ob 1/99a' }] } },
      ],
      page: 1,
      pageSize: 20,
      total: 1,
    });
    const result = await runToolContract(risSearchCaseLaw, {
      court: 'justiz',
      include_decisions: true,
    });
    expect(contentText(result)).toContain('**Decisions:**\n- **Case:** 5 Ob 1/99a');
  });
});

// The fold itself is swept across every state parameter in _shared.test.ts; this pins that a
// result's own state value works as the next call's state filter on the wire path.
describe('risSearchCaseLaw — state names in state (#58)', () => {
  it('accepts the German state name a result carries as the next call’s state', async () => {
    searchCaseLaw.mockResolvedValue(parseSearchResponse(fixture('search-lvwg-tirol.json')));
    const first = await runToolContract(risSearchCaseLaw, { court: 'lvwg', state: 'tirol' });
    const { results } = first.structuredContent as { results: { state?: string }[] };
    const carried = results[0]?.state;
    expect(carried).toBe('Tirol');

    searchCaseLaw.mockClear();
    const second = await runToolContract(risSearchCaseLaw, { court: 'lvwg', state: carried });
    expect(second.isError).not.toBe(true);
    expect(searchCaseLaw.mock.calls[0]?.[0]).toMatchObject({ state: 'tirol' });
  });
});

// The court fold is tabled in _shared.test.ts; this pins that a record's own court value, as
// the next call's court, sends the RIS request its code does.
describe('risSearchCaseLaw — a record’s court as the next call’s court (#107)', () => {
  it('sends the same RIS request for the court a result carries as for its code', async () => {
    searchCaseLaw.mockResolvedValue(parseSearchResponse(fixture('search-vfgh.json')));
    const first = await runToolContract(risSearchCaseLaw, { court: 'vfgh', query: 'Datenschutz' });
    const { results } = first.structuredContent as { results: { court: string }[] };
    const carried = results[0]?.court;
    expect(carried).toBe('Vfgh');

    const second = await runToolContract(risSearchCaseLaw, {
      court: carried as never,
      query: 'Datenschutz',
    });
    expect(second.isError).not.toBe(true);
    const [byCode, byRecord] = searchCaseLaw.mock.calls.map(
      ([params]) => params as CaseLawSearchParams,
    );
    expect(byRecord).toEqual(byCode);
    expect(buildCaseLawRequest(byRecord as CaseLawSearchParams)).toEqual(
      buildCaseLawRequest(byCode as CaseLawSearchParams),
    );
  });
});

describe('risSearchCaseLaw — content[] reads back the RIS strings (#79)', () => {
  const BASE = 'https://ogd.ris.bka.gv.at/Dokumente/Vfgh/JFT_X';
  const decision: RisHit = {
    application: 'Vfgh',
    contentReferences: [],
    contentUrls: {
      html: `${BASE}/JFT_X.html`,
      pdf: `${BASE}/JFT_(X).pdf`,
      rtf: `${BASE}/JFT_*X*.rtf`,
      xml: `${BASE}/JFT_X.xml`,
    },
    documentNumber: 'JFT_~~X~~',
    metadata: {
      abbreviation: '*DSG*',
      caseNumbers: [HOSTILE_TEXT.inline, HOSTILE_TEXT.pipeAndBackslash],
      collectionNumber: '_1_',
      controller: 'Judikatur',
      decisionDate: '2026-01-01',
      decisionDocumentType: '`Text`',
      decisionKind: '~~Erkenntnis~~',
      decisionUrl: 'https://ogd.ris.bka.gv.at/Dokument.wxe?Abfrage=Vfgh&Dokumentnummer=JFT_X',
      ecli: 'ECLI:AT:VFGH:2026:<b>X</b>',
      guidingPrinciple: HOSTILE_TEXT.multiLineTitle,
      headnotesUrl: 'https://ogd.ris.bka.gv.at/Ergebnis.wxe?Abfrage=Vfgh&Rechtssatz=JFR_X',
      indexes: [HOSTILE_TEXT.blockMarkers, '10/10 *Datenschutz*'],
      keywords: HOSTILE_TEXT.inline,
      legalAreas: [],
      legalForceNote: HOSTILE_TEXT.listOpener,
      normType: '_BG_',
      normsCited: [HOSTILE_TEXT.listOpener, 'DSG §1 [a](b)'],
      note: HOSTILE_TEXT.blockMarkers,
      reference: '<i>BGBl I 165/1999</i>',
      state: '# Tirol',
      summary: HOSTILE_TEXT.listOpener,
      title: HOSTILE_TEXT.multiLineTitle,
    },
    organ: HOSTILE_TEXT.inline,
  };
  const transparency: RisHit = {
    application: 'Upts',
    contentReferences: [],
    contentUrls: {},
    documentNumber: 'UPTS_~~1~~',
    metadata: {
      caseNumbers: [],
      controller: 'Sonstige',
      decisionDate: '2026-02-02',
      issuers: [],
      keywords: '`k`',
      normsCited: ['1. PartG §6'],
      party: '> Partei',
      summary: HOSTILE_TEXT.blockMarkers,
    },
  };

  async function run() {
    searchCaseLaw.mockResolvedValue({
      hits: [decision, transparency],
      page: 1,
      pageSize: 20,
      total: 2,
    });
    const result = await runToolContract(risSearchCaseLaw, { court: 'vfgh' });
    expect(result.isError).not.toBe(true);
    return { result, ...risSearchCaseLaw.output.parse(result.structuredContent) };
  }

  it('reads back every string verbatim and every URL as a link destination', async () => {
    const { result, results } = await run();
    expectReadBack(result, results);
  });

  it('heads a decision by its escaped case numbers, an uncased record by its document number', async () => {
    const { result } = await run();
    expect(readFormatBlock(result).headings).toEqual([
      `${HOSTILE_TEXT.inline}, ${HOSTILE_TEXT.pipeAndBackslash}`,
      'UPTS_~~1~~',
    ]);
  });
});
