/**
 * @fileoverview Tests for the dropped-filter check — which filters it asks RIS about, the two
 * ways it asks (the NOT probe for the query, two collection totals for every other filter), and
 * what each answer means: dropped, honored, or not known. The rule is tabled here with a stub
 * search; each search tool's own suite proves its wiring. The deadline and cancellation cases
 * run through a real `RisService` over a stubbed fetch, since the shared budget and the
 * cancellation class come from there.
 * @module tests/tools/_dropped-filters.test
 */

import { readFileSync } from 'node:fs';

import {
  JsonRpcErrorCode,
  McpError,
  serviceUnavailable,
  timeout,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { rejectDroppedFilters } from '@/mcp-server/tools/definitions/_dropped-filters.js';
import type { CaseLawSearchParams, GazetteSearchParams } from '@/services/ris/request-builder.js';
import { RisService, type SharedSearchBudget } from '@/services/ris/ris-service.js';

const ERRORS = [
  {
    reason: 'invalid_query',
    code: JsonRpcErrorCode.ValidationError,
    when: 'A dropped filter.',
    recovery: 'For a page past the end, request a lower page, starting from 1.',
  },
] as const;

/** The whole collection, as `base` selects it, and the caller's narrowed search. */
const COLLECTION_TOTAL = 50_091;
const SEARCH_TOTAL = 137;

const BASE: CaseLawSearchParams = { court: 'vfgh', decisionType: 'all' };
/** The caller's own narrowing, which the NOT probe keeps and the collection totals leave out. */
const WINDOW = { decidedFrom: '2026-09-01', decidedTo: '2026-09-30' } as const;

const search = vi.fn<(params: CaseLawSearchParams) => Promise<{ total: number }>>();

/** Check a vfgh search for `filters` that matched `total` documents. */
function check(
  filters: Partial<CaseLawSearchParams>,
  {
    ctx = createMockContext({ errors: ERRORS }),
    total = SEARCH_TOTAL,
    ...rest
  }: { ctx?: ReturnType<typeof createMockContext>; not?: 'NOT'; total?: number } = {},
) {
  return rejectDroppedFilters<CaseLawSearchParams>(
    {
      base: BASE,
      collection: 'vfgh',
      params: { ...BASE, ...WINDOW, page: 3, pageSize: 20, ...filters },
      search: search as never,
      total,
      ...rest,
    },
    ctx as never,
  );
}

async function rejection(pending: Promise<unknown>): Promise<McpError> {
  const error = await pending.then(
    () => undefined,
    (e: unknown) => e,
  );
  if (!(error instanceof McpError)) throw new Error('expected an McpError');
  return error;
}

/**
 * Answer like RIS: `dropped` values match whatever the rest of the request matches, so their
 * NOT probe does too; every other value is honored, so its probe matches nothing and it lowers
 * the collection's total.
 */
function answerLikeRis(dropped: readonly string[]) {
  search.mockImplementation(async ({ query, ...params }) => {
    if (query !== undefined) {
      const probed = /^\((.*)\) (?:NICHT|NOT) \(\1\)$/su.exec(query)?.[1];
      if (probed === undefined) throw new Error(`not a NOT probe: ${query}`);
      return { total: dropped.includes(probed) ? SEARCH_TOTAL : 0 };
    }
    const honored = [params.caseNumber, params.norm, params.collectionNumber].some(
      (value) => value !== undefined && !dropped.includes(value),
    );
    return { total: honored ? 4 : COLLECTION_TOTAL };
  });
}

beforeEach(() => {
  search.mockReset();
});

describe('rejectDroppedFilters — which filters are checked (#137)', () => {
  it.each([
    ['a Latin letter', { norm: 'DSG §1' }],
    ['a quoted phrase', { query: '"personenbezogene Daten"' }],
    ['a trailing wildcard', { query: 'Datenschutz*' }],
    ['a hyphenated abbreviation', { query: 'B-VG' }],
    ['digits only', { collectionNumber: '19.632' }],
    ['digits between wildcards', { caseNumber: '*1485*' }],
    ['a Latin letter outside ASCII', { query: 'č' }],
    ['no text filter at all', {}],
  ] as const)('sends nothing for %s', async (_label, filters) => {
    await expect(check(filters)).resolves.toBeUndefined();
    expect(search).not.toHaveBeenCalled();
  });

  it('sends nothing for a symbol-only filter when the search matched nothing', async () => {
    await expect(check({ caseNumber: '!!!', query: '%' }, { total: 0 })).resolves.toBeUndefined();
    expect(search).not.toHaveBeenCalled();
  });
});

describe('rejectDroppedFilters — query, by excluding its own matches (#137)', () => {
  it.each(['!!!', '数据保护', '/', '""', '²'])(
    'rejects a dropped query %j with the totals RIS gave',
    async (query) => {
      answerLikeRis([query]);
      const error = await rejection(check({ query }));
      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.message).toBe(
        `RIS dropped query "${query}": the search matched 137 documents, and still 137 when told to leave out everything query matches. Omit query to search unfiltered.`,
      );
      expect(error.data).toEqual({
        reason: 'invalid_query',
        recovery: { hint: 'Change or drop query, as the message describes.' },
      });
      expect(search).toHaveBeenCalledTimes(1);
    },
  );

  // RIS answers a space beside a parenthesis with HTTP 500, so the probe would never settle.
  it.each([' § ', '§ ', '\t§', '\u00a0§\u00a0'])(
    'probes %j without its outer space',
    async (query) => {
      answerLikeRis([]);
      await expect(check({ query })).resolves.toBeUndefined();
      expect(search.mock.calls.map(([params]) => params.query)).toEqual(['(§) NICHT (§)']);
    },
  );

  it('repeats the caller’s search at page 1, size 10, with the value parenthesized on both sides', async () => {
    answerLikeRis([]);
    await check({ caseNumber: 'E3591/2025', query: '! §' });
    expect(search.mock.calls).toEqual([
      [
        {
          ...BASE,
          ...WINDOW,
          caseNumber: 'E3591/2025',
          page: 1,
          pageSize: 10,
          query: '(! §) NICHT (! §)',
        },
      ],
    ]);
  });

  it.each(['§', '%', '&', '_', '€'])(
    'accepts an honored query %j in one request',
    async (query) => {
      answerLikeRis([]);
      await expect(check({ query })).resolves.toBeUndefined();
      expect(search).toHaveBeenCalledTimes(1);
    },
  );

  it('accepts an honored query that every document of the collection matches', async () => {
    // Every Upts decision holds §, so its total equals the collection's; only the probe tells.
    answerLikeRis([]);
    await expect(check({ query: '§' }, { total: COLLECTION_TOTAL })).resolves.toBeUndefined();
  });

  it('asks with NOT where the collection takes the English operators', async () => {
    answerLikeRis(['!!!']);
    await rejection(check({ query: '!!!' }, { not: 'NOT' }));
    expect(search.mock.calls[0]![0].query).toBe('(!!!) NOT (!!!)');
  });

  it('names query when the caller’s query was sent as the title', async () => {
    const gazette = vi.fn(async (_params: GazetteSearchParams) => ({ total: 28_547 }));
    const error = await rejection(
      rejectDroppedFilters<GazetteSearchParams>(
        {
          base: { application: 'BgblAlt' },
          collection: 'BgblAlt',
          params: { application: 'BgblAlt', title: '!!!' },
          queryParam: 'title',
          search: gazette as never,
          total: 28_547,
        },
        createMockContext({ errors: ERRORS }) as never,
      ),
    );
    expect(gazette.mock.calls).toEqual([
      [{ application: 'BgblAlt', page: 1, pageSize: 10, title: '(!!!) NICHT (!!!)' }],
    ]);
    expect(error.message).toMatch(/^RIS dropped query "!!!"/u);
    expect(error.message).toMatch(/Omit query to search unfiltered\.$/u);
    expect(error.message).not.toContain('title');
  });
});

describe('rejectDroppedFilters — every other filter, by two collection totals (#137)', () => {
  it('compares the collection with and without the filter alone', async () => {
    answerLikeRis(['!!!']);
    const error = await rejection(check({ caseNumber: '!!!', norm: 'DSG §1' }));
    expect(search.mock.calls).toEqual([
      [{ ...BASE, page: 1, pageSize: 10 }],
      [{ ...BASE, caseNumber: '!!!', page: 1, pageSize: 10 }],
    ]);
    expect(error.message).toBe(
      'case_number "!!!" excludes nothing: RIS returns 50091 documents of vfgh with it and 50091 without it. Omit case_number to search unfiltered.',
    );
    expect(error.data).toEqual({
      reason: 'invalid_query',
      recovery: { hint: 'Change or drop case_number, as the message describes.' },
    });
  });

  it.each([
    ['one fewer document', COLLECTION_TOTAL - 1, false],
    ['no document', 0, false],
    ['the same total', COLLECTION_TOTAL, true],
    // RIS adds documents while the two requests run.
    ['a higher total', COLLECTION_TOTAL + 2, true],
  ] as const)('reads %s with the filter', async (_label, filtered, dropped) => {
    search.mockImplementation(async ({ norm }) => ({
      total: norm === undefined ? COLLECTION_TOTAL : filtered,
    }));
    const outcome = await check({ norm: '§' }).then(
      () => false,
      () => true,
    );
    expect(outcome).toBe(dropped);
  });

  it('tests each filter alone against one shared total, and names every dropped one', async () => {
    answerLikeRis(['!!!', '-']);
    const error = await rejection(check({ caseNumber: '!!!', collectionNumber: '-', norm: '§' }));
    expect(search).toHaveBeenCalledTimes(4);
    expect(error.message).toContain('case_number "!!!" excludes nothing');
    expect(error.message).toContain('collection_number "-" excludes nothing');
    expect(error.message).not.toContain('norm');
    expect(error.message).toMatch(
      / Omit case_number and collection_number to search unfiltered\.$/u,
    );
    expect(error.data?.recovery).toEqual({
      hint: 'Change or drop case_number and collection_number, as the message describes.',
    });
  });

  it('names only the dropped filter beside an honored query', async () => {
    answerLikeRis(['!!!']);
    const error = await rejection(check({ caseNumber: '!!!', query: '%' }));
    expect(search).toHaveBeenCalledTimes(3);
    expect(error.message).toMatch(/^case_number "!!!" excludes nothing/u);
    expect(error.message).not.toContain('query');
  });

  it('names a dropped query and a dropped filter in one error', async () => {
    answerLikeRis(['!!!']);
    const error = await rejection(check({ query: '!!!', caseNumber: '!!!' }));
    expect(error.message).toContain('RIS dropped query "!!!"');
    expect(error.message).toContain('case_number "!!!" excludes nothing');
    expect(error.message).toMatch(/ Omit query and case_number to search unfiltered\.$/u);
  });
});

describe('rejectDroppedFilters — a check RIS did not answer (#137)', () => {
  const NOT_KNOWN = (fields: string) =>
    `RIS may have dropped ${fields}, so these results may be unfiltered: RIS ignores some values that hold no Latin letter or digit 0–9, and the request that checks for it failed. Repeat the call to check again, or omit ${fields}.`;

  it.each([
    [JsonRpcErrorCode.Forbidden, 'RIS refused access'],
    [JsonRpcErrorCode.NotFound, 'RIS_API_BASE_URL'],
    [JsonRpcErrorCode.RateLimited, 'Honor Retry-After (120)'],
  ] as const)('does not recommend repeating a refused filter check (%i)', async (code, hint) => {
    search.mockRejectedValue(new McpError(code, 'Refused', { retryAfter: '120' }));
    const notice = await check({ query: '%', caseNumber: '!!!' });
    expect(notice).toContain('RIS may have dropped query and case_number');
    expect(notice).toContain(hint);
    expect(notice).not.toContain('Repeat the call');
  });

  it.each([
    ['a deadline', timeout('fetch GET https://data.bka.gv.at timed out.', {})],
    ['an outage', serviceUnavailable('RIS returned an HTML error page.', {})],
    ['a rejected probe', validationError('Die Suchabfrage ist ungültig.', {})],
  ])('reports the filter as not known after %s', async (_label, failure) => {
    search.mockRejectedValue(failure);
    await expect(check({ query: '!!!' })).resolves.toBe(NOT_KNOWN('query'));
    await expect(check({ caseNumber: '!!!' })).resolves.toBe(NOT_KNOWN('case_number'));
    await expect(check({ query: '§', caseNumber: '!!!' })).resolves.toBe(
      NOT_KNOWN('query and case_number'),
    );
  });

  it.each(['with the filter', 'without it'])(
    'needs both totals: the one %s failing leaves the filter not known',
    async (which) => {
      search.mockImplementation(async ({ norm }) => {
        if ((norm === undefined) === (which === 'without it')) throw timeout('timed out', {});
        return { total: COLLECTION_TOTAL };
      });
      await expect(check({ norm: '!!!' })).resolves.toBe(NOT_KNOWN('norm'));
    },
  );

  it('rejects on a proven drop although another check failed, naming only the proven one', async () => {
    search.mockImplementation(async ({ query }) => {
      if (query !== undefined) throw timeout('timed out', {});
      return { total: COLLECTION_TOTAL };
    });
    const error = await rejection(check({ caseNumber: '!!!', query: '%' }));
    expect(error.message).toMatch(/^case_number "!!!" excludes nothing/u);
    expect(error.message).not.toContain('query');
  });

  it('lets an honored filter through and names only the one not known', async () => {
    search.mockImplementation(async ({ query }) => {
      if (query !== undefined) return { total: 0 };
      throw timeout('timed out', {});
    });
    await expect(check({ caseNumber: '!!!', query: '%' })).resolves.toBe(NOT_KNOWN('case_number'));
  });

  it('does not absorb a fault that is not RIS’s', async () => {
    search.mockRejectedValue(new TypeError('not a RIS failure'));
    await expect(check({ query: '!!!' })).rejects.toThrow(TypeError);
  });
});

describe('rejectDroppedFilters — deadline and cancellation through the real service (#137)', () => {
  const PAGE = readFileSync(
    new URL('../fixtures/ris/search-vfgh-e3591-2025-percent.json', import.meta.url),
    'utf8',
  );
  const PARAMS: CaseLawSearchParams = { ...BASE, caseNumber: 'E3591/2025', query: '%' };

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  /** A vfgh search answered after `firstMs`, whose check request RIS then never answers. */
  async function searchThenHang(firstMs: number, signal?: AbortSignal) {
    const service = new RisService('ris-austria-mcp-server/test');
    const fetchMock = vi.fn((_url: unknown, init: { signal?: AbortSignal }) => {
      const first = fetchMock.mock.calls.length === 1;
      return new Promise<Response>((resolve, reject) => {
        if (first) setTimeout(() => resolve(new Response(PAGE)), firstMs);
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason as Error));
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const ctx = createMockContext({ errors: ERRORS, ...(signal && { signal }) });
    const budget: SharedSearchBudget = {};
    const ask = (params: CaseLawSearchParams) => service.searchCaseLaw(params, ctx, budget);
    const { total } = await ask(PARAMS);
    expect(total).toBe(2);
    return await rejectDroppedFilters<CaseLawSearchParams>(
      { base: BASE, collection: 'vfgh', params: PARAMS, search: ask, total },
      ctx as never,
    );
  }

  it('settles on the budget the search left, with the filter not known', async () => {
    vi.useFakeTimers();
    const startedAt = Date.now();
    let settledAt = 0;
    const pending = searchThenHang(30_000).finally(() => {
      settledAt = Date.now();
    });
    await vi.advanceTimersByTimeAsync(120_000);
    await expect(pending).resolves.toContain('RIS may have dropped query');
    expect(settledAt - startedAt).toBe(48_000);
  });

  it('rethrows the caller’s cancellation instead of answering', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const pending = rejection(searchThenHang(1_000, controller.signal));
    await vi.advanceTimersByTimeAsync(5_000);
    controller.abort();
    await vi.advanceTimersByTimeAsync(60_000);
    expect((await pending).code).toBe(JsonRpcErrorCode.RequestCancelled);
  });
});
