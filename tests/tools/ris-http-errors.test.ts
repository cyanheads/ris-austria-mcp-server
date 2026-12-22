/**
 * @fileoverview RIS HTTP errors from fetch through both tool response surfaces.
 * @module tests/tools/ris-http-errors.test
 */
import { readFileSync } from 'node:fs';
import { config } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { risGetDocument } from '@/mcp-server/tools/definitions/ris-get-document.tool.js';
import { risLookupCitation } from '@/mcp-server/tools/definitions/ris-lookup-citation.tool.js';
import { risSearchAnnouncements } from '@/mcp-server/tools/definitions/ris-search-announcements.tool.js';
import { risSearchCaseLaw } from '@/mcp-server/tools/definitions/ris-search-case-law.tool.js';
import { risSearchDrafts } from '@/mcp-server/tools/definitions/ris-search-drafts.tool.js';
import { risSearchGazette } from '@/mcp-server/tools/definitions/ris-search-gazette.tool.js';
import { risSearchLegislation } from '@/mcp-server/tools/definitions/ris-search-legislation.tool.js';
import { risTrackChanges } from '@/mcp-server/tools/definitions/ris-track-changes.tool.js';
import { initRisService } from '@/services/ris/ris-service.js';

import { contentText, readCommonMark } from './_wire.js';

beforeAll(() => initRisService(config));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const calls = [
  ['legislation', () => runToolContract(risSearchLegislation, { title: 'ABGB' })],
  ['case law', () => runToolContract(risSearchCaseLaw, { court: 'justiz', query: 'Miete' })],
  ['drafts', () => runToolContract(risSearchDrafts, { stage: 'review_drafts' })],
  ['gazette', () => runToolContract(risSearchGazette, { scope: 'federal', query: 'Miete' })],
  ['announcements', () => runToolContract(risSearchAnnouncements, { collection: 'veterinary' })],
  ['lookup', () => runToolContract(risLookupCitation, { citation: 'ABGB §1' })],
  ['changes', () => runToolContract(risTrackChanges, { application: 'BrKons' })],
  [
    'document',
    () =>
      runToolContract(risGetDocument, { application: 'BrKons', document_number: 'NOR40232127' }),
  ],
] as const;

describe('citation filter rejection', () => {
  const empty = readFileSync(
    new URL('../fixtures/ris/search-zero-hits.json', import.meta.url),
    'utf8',
  );

  it.each([
    ['§ 6 DSG', 1],
    ['§ 1295 f ABGB', 2],
    ['§ 3 Aerztegesetz 1998', 3],
    ['VwGVG 2014 §28', 2],
    ['PrivatstiftungsG §17', 2],
    ['Ra 2026/03/0027-5', 2],
    ['6 Ob 56/21k', 1],
    ['VwSlg 296/1948', 2],
    ['VfSlg 19.632/2012', 1],
    ['LGBl. Nr. 158/2013', 2],
    ['BGBl. I Nr. 98/2025', 1],
    ['RS0022961', 1],
    ['ECLI:AT:OGH0002:1959:RS0022961', 1],
    ['https://www.ris.bka.gv.at/eli/bgbl/1974/60/P75/NOR12029618', 1],
    ['https://www.ris.bka.gv.at/eli/bgbl/I/2012/51/20120605', 1],
  ] as const)(
    'distinguishes an unavailable answer for %s from a zero-hit page',
    async (citation, attempt) => {
      let count = 0;
      vi.stubGlobal('fetch', async () =>
        ++count === attempt ? new Response(null, { status: 422 }) : new Response(empty),
      );
      const reply = await runToolContract(risLookupCitation, {
        citation,
        ...(citation.startsWith('LGBl') && { state: 'tirol' }),
      });
      expect(count).toBe(attempt);
      expect(reply.structuredContent).toMatchObject({
        found: false,
        guidance: expect.stringContaining('rejected'),
      });
      expect(readCommonMark(contentText(reply))).toContain('unknown');
    },
  );

  it('keeps an accepted empty search distinct', async () => {
    vi.stubGlobal('fetch', async () => new Response(empty));
    const reply = await runToolContract(risLookupCitation, { citation: '§ 1295 f ABGB' });
    expect(reply.structuredContent).toMatchObject({
      found: false,
      guidance: expect.stringContaining('No document for ABGB § 1295 '),
    });
    expect(readCommonMark(contentText(reply))).not.toContain('rejected');
  });
});

describe('VwGH coverage count rejection', () => {
  it.each([200, 422, 500])(
    'keeps the primary hits when RIS rejects the count (%i)',
    async (status) => {
      const page = readFileSync(
        new URL('../fixtures/ris/search-vwgh-2026-03-0027-both.json', import.meta.url),
        'utf8',
      );
      const norms: (string | null)[] = [];
      vi.stubGlobal('fetch', async (url: string) => {
        norms.push(new URL(url).searchParams.get('Norm'));
        if (norms.length === 1) return new Response(page);
        if (status === 422) return new Response(null, { status });
        return Response.json(
          { OgdSearchResult: { Error: { Message: 'soap:Client Norm rejected' } } },
          { status },
        );
      });
      const result = await runToolContract(risSearchCaseLaw, { court: 'vwgh', norm: 'DSG §1' });
      expect(norms).toEqual(['DSG §1', '"Auswertung in Arbeit"']);
      expect(result.structuredContent).toMatchObject({
        totalCount: 1,
        results: [{ document_number: 'JWT_2026030027_20261123L00' }],
        notice: expect.stringContaining('unavailable'),
      });
      const text = readCommonMark(contentText(result));
      expect(text).toContain('JWT_2026030027_20261123L00');
      expect(text).toContain('unavailable');
    },
  );
});

describe.each(calls)('RIS HTTP failures on %s', (name, run) => {
  it.each([
    [403, JsonRpcErrorCode.Forbidden, 'access_denied', false, /refused access/iu],
    [
      404,
      JsonRpcErrorCode.NotFound,
      ...(name === 'document'
        ? (['document_not_found', undefined, /fresh search/u] as const)
        : (['endpoint_not_found', false, /RIS_API_BASE_URL/u] as const)),
    ],
    [429, JsonRpcErrorCode.RateLimited, 'rate_limited', true, /fewer concurrent requests/u],
    [503, JsonRpcErrorCode.ServiceUnavailable, 'upstream_error', true, /retry/iu],
  ] as const)(
    'describes HTTP %i without exposing the response body',
    async (status, code, reason, retryable, hint) => {
      vi.useFakeTimers();
      vi.stubGlobal('fetch', async () => new Response('untrusted-body', { status }));
      const pending = run();
      await vi.advanceTimersByTimeAsync(60_000);
      const result = await pending;
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code,
          data: {
            reason,
            ...(retryable !== undefined && { retryable }),
            recovery: { hint: expect.stringMatching(hint) },
          },
        },
      });
      const text = readCommonMark(contentText(result));
      expect(text).toContain(reason);
      expect(text).toMatch(hint);
      expect(JSON.stringify(result)).not.toContain('untrusted-body');
      expect(JSON.stringify(result)).not.toContain('retryAfter');
    },
  );

  it('preserves the server wait on a throttle', async () => {
    vi.stubGlobal(
      'fetch',
      async () => new Response(null, { status: 429, headers: { 'Retry-After': '120' } }),
    );
    const result = await run();
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'rate_limited', retryAfter: '120', retryable: true } },
    });
    expect(contentText(result)).toContain('retry after `120`');
  });
});
