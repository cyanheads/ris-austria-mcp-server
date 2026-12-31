/**
 * @fileoverview Offline RisService tests: the content-URL SSRF guard, per-application
 * content-URL construction from the path-segment map on the default content host, the
 * HTTP-500 error-envelope translation, the content host's bot-check page, a redirect RIS
 * answers with (followed, or looping), and the PDF read's byte ceiling and deadline (fetch stubbed —
 * no network), a request-builder rejection failing before any request is sent, the retry
 * budget a search spends alone or shares with the searches chained after it (fake timers), and
 * the init/accessor contract.
 * Network-bound methods are otherwise exercised at build time against the live API.
 * @module tests/services/ris/ris-service
 */

import { readFileSync } from 'node:fs';

import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, type MockContextLogger } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { parseSearchResponse } from '@/services/ris/normalizer.js';
import {
  assertFetchableDocumentUrl,
  getRisService,
  RisService,
  type SharedSearchBudget,
} from '@/services/ris/ris-service.js';

const CONTENT_BASE = 'https://www.ris.bka.gv.at';
/** The default content host (`RIS_CONTENT_BASE_URL` unset) that rendition URLs are built on. */
const DEFAULT_CONTENT_HOST = 'https://ogd.ris.bka.gv.at';

/** Read a fixture as the raw body text RIS puts on the wire. */
function rawFixture(name: string): string {
  return readFileSync(new URL(`../../fixtures/ris/${name}`, import.meta.url), 'utf8');
}

function expectValidationError(fn: () => unknown, messagePart?: string): void {
  let caught: McpError | undefined;
  try {
    fn();
  } catch (error) {
    caught = error as McpError;
  }
  expect(caught).toBeInstanceOf(McpError);
  expect(caught!.code).toBe(JsonRpcErrorCode.ValidationError);
  if (messagePart !== undefined) expect(caught!.message).toContain(messagePart);
}

/**
 * Stub the network with a request the caller cancels mid-flight: the caller's signal aborts and
 * fetch rejects with the `AbortError` that follows. Returns that caller's signal and the mock. An
 * `AbortError` with no aborted signal behind it is a network failure, not a cancellation.
 */
function stubCallerAbort(): { fetchMock: ReturnType<typeof vi.fn>; signal: AbortSignal } {
  const controller = new AbortController();
  const fetchMock = vi.fn(() => {
    controller.abort();
    return Promise.reject(new DOMException('The operation was aborted.', 'AbortError'));
  });
  vi.stubGlobal('fetch', fetchMock);
  return { fetchMock, signal: controller.signal };
}

describe('assertFetchableDocumentUrl', () => {
  it('accepts content-host URLs under /Dokumente/', () => {
    const url = `${CONTENT_BASE}/Dokumente/Bundesnormen/NOR11013238/NOR11013238.html`;
    expect(assertFetchableDocumentUrl(url, CONTENT_BASE).href).toBe(url);
  });

  it('rejects other hosts, other paths, and malformed URLs', () => {
    expectValidationError(() =>
      assertFetchableDocumentUrl(
        'https://evil.example.com/Dokumente/Bundesnormen/x/x.html',
        CONTENT_BASE,
      ),
    );
    expectValidationError(() =>
      assertFetchableDocumentUrl(`${CONTENT_BASE}/GeltendeFassung.wxe?x=1`, CONTENT_BASE),
    );
    expectValidationError(() =>
      // Same hostname, different scheme/origin.
      assertFetchableDocumentUrl(
        'http://www.ris.bka.gv.at/Dokumente/Bundesnormen/x/x.html',
        CONTENT_BASE,
      ),
    );
    expectValidationError(() => assertFetchableDocumentUrl('not a url', CONTENT_BASE));
  });
});

describe('assertFetchableDocumentUrl — the two RIS content origins (#43)', () => {
  /** A live Begut search page trimmed to one record; RIS now emits every URL on the OGD host. */
  const [hit] = parseSearchResponse(
    JSON.parse(rawFixture('search-begut-ogd.json')) as unknown,
  ).hits;

  it('accepts the OGD-host main-document and companion URLs a search result carries', () => {
    const urls = [
      hit?.contentUrls.html,
      hit?.contentUrls.xml,
      ...(hit?.contentReferences ?? [])
        .filter((ref) => ref.type === 'Material' || ref.type === 'Letter')
        .map((ref) => ref.urls.html ?? ref.urls.pdf),
    ];
    expect(urls.length).toBeGreaterThanOrEqual(4);
    for (const url of urls) {
      expect(url).toMatch(/^https:\/\/ogd\.ris\.bka\.gv\.at\/Dokumente\//u);
      expect(assertFetchableDocumentUrl(url as string, CONTENT_BASE).href).toBe(url);
    }
  });

  it('keeps accepting the www host', () => {
    const url = `${CONTENT_BASE}/Dokumente/Begut/B/B.html`;
    expect(assertFetchableDocumentUrl(url, CONTENT_BASE).href).toBe(url);
  });

  it.each([
    'https://data.bka.gv.at/Dokumente/Begut/B/B.html',
    'https://ris.bka.gv.at/Dokumente/Begut/B/B.html',
    'http://ogd.ris.bka.gv.at/Dokumente/Begut/B/B.html',
    'https://ogd.ris.bka.gv.at.evil.example/Dokumente/Begut/B/B.html',
    'https://ogd-ris.bka.gv.at/Dokumente/Begut/B/B.html',
    'https://ogd.ris.bka.gv.at:8443/Dokumente/Begut/B/B.html',
    'https://ogd.ris.bka.gv.at/GeltendeFassung.wxe?Abfrage=Begut',
  ])('rejects %s', (url) => {
    expectValidationError(
      () => assertFetchableDocumentUrl(url, CONTENT_BASE),
      'https://www.ris.bka.gv.at or https://ogd.ris.bka.gv.at',
    );
  });

  it('fetches an OGD-host document URL through fetchDocumentContent', async () => {
    const url = hit?.contentUrls.html as string;
    const fetchMock = vi.fn(() => Promise.resolve(new Response('<p>Body</p>', { status: 200 })));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const content = await new RisService('ris-austria-mcp-server/test').fetchDocumentContent(
        url,
        createMockContext(),
      );
      expect(content).toMatchObject({ text: '<p>Body</p>', url });
      expect(fetchMock).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('RisService.buildDocumentContentUrl', () => {
  const service = new RisService('ris-austria-mcp-server/test');

  it('builds content URLs from the per-application path-segment map', () => {
    expect(service.buildDocumentContentUrl('BrKons', 'NOR11013238', 'html')).toBe(
      `${DEFAULT_CONTENT_HOST}/Dokumente/Bundesnormen/NOR11013238/NOR11013238.html`,
    );
    expect(service.buildDocumentContentUrl('GrA', 'GEMREA_OB_41203_20260703_3', 'pdf')).toBe(
      `${DEFAULT_CONTENT_HOST}/Dokumente/GemeinderechtAuth/GEMREA_OB_41203_20260703_3/GEMREA_OB_41203_20260703_3.pdf`,
    );
    expect(service.buildDocumentContentUrl('Vfgh', 'JFR_20260616_26V00023_01', 'xml')).toBe(
      `${DEFAULT_CONTENT_HOST}/Dokumente/Vfgh/JFR_20260616_26V00023_01/JFR_20260616_26V00023_01.xml`,
    );
  });

  it('percent-encodes document numbers with non-ASCII letters', () => {
    const url = service.buildDocumentContentUrl(
      'Upts',
      'UPTS_20260427_2026_0_074_605_UPTS_Grüne',
      'pdf',
    );
    expect(url).toContain('/Dokumente/Upts/UPTS_20260427_2026_0_074_605_UPTS_Gr%C3%BCne/');
    expect(assertFetchableDocumentUrl(url, CONTENT_BASE)).toBeInstanceOf(URL);
  });

  it('rejects BgblAlt (no content URLs), unknown applications, and unsafe document numbers', () => {
    expectValidationError(
      () => service.buildDocumentContentUrl('BgblAlt', 'glo1940_0049_00357', 'html'),
      'BgblAlt',
    );
    expectValidationError(
      () => service.buildDocumentContentUrl('Bogus', 'NOR1', 'html'),
      'Unknown',
    );
    expectValidationError(() =>
      service.buildDocumentContentUrl('BrKons', '../../etc/passwd', 'html'),
    );
    expectValidationError(() => service.buildDocumentContentUrl('BrKons', 'NOR1?x=1', 'html'));
    expectValidationError(() => service.buildDocumentContentUrl('BrKons', '', 'html'));
  });

  it('builds a document number with a dot inside it, which stays one path segment', () => {
    expect(service.buildDocumentContentUrl('BrKons', 'NOR1.1', 'html')).toBe(
      `${DEFAULT_CONTENT_HOST}/Dokumente/Bundesnormen/NOR1.1/NOR1.1.html`,
    );
  });

  it('refuses a dot segment as the document number, before any URL is built', () => {
    for (const documentNumber of ['.', '..']) {
      expectValidationError(
        () => service.buildDocumentContentUrl('BrKons', documentNumber, 'html'),
        `document_number "${documentNumber}" is not a valid RIS document number.`,
      );
    }
  });

  // A draft's companion documents (Erläuterungen, Textgegenüberstellung, WFA, covering
  // letter, annexes) live in the parent document's folder under an opaque per-record
  // filename, so they are addressed by name rather than reconstructed.
  it('builds a companion-document URL inside the document folder', () => {
    expect(
      service.buildDocumentContentUrl(
        'Begut',
        'BEGUT_8E53444F_FF2D_4C7A_944B_B79785E8F290',
        'html',
        'Materialien_0001_2716E555_EB43_4642_A87A_3CF88FFCDB08',
      ),
    ).toBe(
      `${DEFAULT_CONTENT_HOST}/Dokumente/Begut/BEGUT_8E53444F_FF2D_4C7A_944B_B79785E8F290/Materialien_0001_2716E555_EB43_4642_A87A_3CF88FFCDB08.html`,
    );
  });

  it('holds the companion filename to the same safe-character pattern as the document number', () => {
    for (const contentName of ['../../etc/passwd', 'Materialien_0001?x=1', 'a/b', '']) {
      expectValidationError(() =>
        service.buildDocumentContentUrl('Begut', 'BEGUT_COO_2026_0001', 'html', contentName),
      );
    }
  });
});

describe('RisService — an announcement type outside the RIS enumeration (#59)', () => {
  const service = new RisService('ris-austria-mcp-server/test');

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each(['court_rules', 'trade_exam_rules', 'veterinary'] as const)(
    '%s: type Bogus fails locally, with no request sent to RIS',
    async (collection) => {
      const fetchMock = vi.fn(() => Promise.resolve(new Response('{}', { status: 200 })));
      vi.stubGlobal('fetch', fetchMock);
      const err = await service
        .searchAnnouncements({ collection, type: 'Bogus' }, createMockContext())
        .catch((e: unknown) => e);
      expect((err as McpError).code).toBe(JsonRpcErrorCode.ValidationError);
      expect((err as McpError).data).toMatchObject({ param: 'type', value: 'Bogus' });
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );
});

describe('RisService — HTTP 500 carrying a RIS error envelope', () => {
  const service = new RisService('ris-austria-mcp-server/test');

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** Stub the network with one non-2xx response body, and report the call count. */
  function stubFetch(body: string, status = 500): ReturnType<typeof vi.fn> {
    const fetchMock = vi.fn(() =>
      Promise.resolve(new Response(body, { status, statusText: 'Internal Server Error' })),
    );
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  it('translates an out-of-range page into ValidationError instead of a 500-shaped InternalError', async () => {
    const fetchMock = stubFetch(rawFixture('error-500-page-overflow.json'));
    const err = await service
      .trackChanges({ application: 'Dsk', changedFrom: '2026-07-01', page: 2 }, createMockContext())
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(McpError);
    // The bug: HTTP 500 mapped straight to InternalError, discarding RIS's explanation.
    expect((err as McpError).code).not.toBe(JsonRpcErrorCode.InternalError);
    expect((err as McpError).code).toBe(JsonRpcErrorCode.ValidationError);
    expect((err as McpError).message).toBe(
      'Die Seitennummer ist höher als die Anzahl der verfügbaren Seiten',
    );
    // ValidationError is not a transient code — withRetry must not burn attempts on it.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('translates a non-paging rejected parameter the same way (envelope-level, not paging-only)', async () => {
    stubFetch(rawFixture('error-500-unknown-application.json'));
    const err = await service
      .trackChanges({ application: 'Dsk' }, createMockContext())
      .catch((e: unknown) => e);

    expect((err as McpError).code).toBe(JsonRpcErrorCode.ValidationError);
    expect((err as McpError).message).toBe('Application NotARealApp not found');
  });

  it('fails fast on a Landesrecht fault rather than retrying it as transient', async () => {
    // Landesrecht wraps its faults in `Bka.Ris.…OgdException: `, pushing the soap:Client
    // prefix off the front. Unclassified faults are ServiceUnavailable — a transient code —
    // so this deterministic input error would otherwise be retried, sleeping ~10s against a
    // rate-limited API before failing anyway.
    const fetchMock = stubFetch(rawFixture('error-500-fulltext-landesrecht.json'));
    const err = await service
      .searchLegislation({ application: 'LrKons', query: '*' }, createMockContext())
      .catch((e: unknown) => e);

    expect((err as McpError).code).toBe(JsonRpcErrorCode.ValidationError);
    expect((err as McpError).code).not.toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reclassifies a 500 carrying no RIS envelope as ServiceUnavailable', async () => {
    stubFetch('<!DOCTYPE html><html>502 Bad Gateway</html>');
    // Aborted signal so withRetry surfaces the first attempt's error without sleeping
    // through the backoff — ServiceUnavailable is transient, unlike the InternalError
    // this used to be.
    const err = await service
      .trackChanges({ application: 'Dsk' }, createMockContext({ signal: AbortSignal.abort() }))
      .catch((e: unknown) => e);

    // Nothing to translate, but a generic upstream 5xx is still an upstream failure — the
    // callers declare it as retryable upstream_error, which they can only map from a
    // ServiceUnavailable. InternalError reached the wire bare (#15).
    expect((err as McpError).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect((err as McpError).code).not.toBe(JsonRpcErrorCode.InternalError);
    expect((err as McpError).data?.status).toBe(500);
  });
});

describe('RisService — search retry budget', () => {
  const service = new RisService('ris-austria-mcp-server/test');

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it.each([500, 503])('retries HTTP %i across the full attempt budget', async (status) => {
    // A 5xx that fails fast costs only the backoff, so the search path keeps every attempt
    // for the case retrying can actually clear.
    const fetchMock = vi.fn(() => Promise.resolve(new Response('{}', { status })));
    vi.stubGlobal('fetch', fetchMock);
    vi.useFakeTimers();

    const pending = service
      .searchLegislation({ application: 'BrKons', query: 'Datenschutz' }, createMockContext())
      .catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(60_000);
    const err = await pending;

    expect((err as McpError).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('does not retry an HTTP 501', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response('{}', { status: 501 })));
    vi.stubGlobal('fetch', fetchMock);
    const error = await service
      .trackChanges({ application: 'Dsk' }, createMockContext())
      .catch((error: unknown) => error);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { status: 501, retryable: false },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps caller cancellation distinct from a search deadline without retrying', async () => {
    const { fetchMock, signal } = stubCallerAbort();
    const error = await service
      .trackChanges({ application: 'Dsk' }, createMockContext({ signal }))
      .catch((error: unknown) => error);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.RequestCancelled,
      data: { errorSource: 'FetchAborted' },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not retry its own deadline — a slow search is expensive, not unlucky', async () => {
    // RIS answers a search by scanning as much of the corpus as the filters leave (measured:
    // an unfiltered Bvwg page costs 3.4s at page_size 10 and 31s at 100), so a second
    // identical request re-runs the same scan and only spends budget the caller's 60s
    // request deadline does not have. Four attempts at the deadline spent ~73s (#23).
    const fetchMock = vi.fn(
      (_url: unknown, init: { signal?: AbortSignal }) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            reject(init.signal?.reason as Error);
          });
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    vi.useFakeTimers();

    const pending = service
      .searchCaseLaw({ court: 'bvwg', decisionType: 'all', pageSize: 100 }, createMockContext())
      .catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(60_000);
    const err = await pending;

    expect((err as McpError).code).toBe(JsonRpcErrorCode.Timeout);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // The flag is internal to the retry decision — the tools' declared upstream_timeout
    // contract is what the caller sees, and it still advertises the deadline as retryable.
    expect((err as McpError).data?.retryable).toBe(false);
  });

  it('caps every attempt with one wall-clock budget so a slow fault cannot multiply it', async () => {
    // The compounding case #23 names: a 5xx that is itself slow. Each attempt gets only what
    // is left of the budget, so the sequence cannot spend the deadline once per attempt.
    const startedAt: number[] = [];
    const fetchMock = vi.fn(async (_url: unknown, init: { signal?: AbortSignal }) => {
      startedAt.push(Date.now());
      return await new Promise<Response>((resolve, reject) => {
        // Burn 30s, then fail transiently — a retryable fault that is itself slow.
        const timer = setTimeout(() => {
          resolve(new Response('{}', { status: 503 }));
        }, 30_000);
        init.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(init.signal?.reason as Error);
        });
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.useFakeTimers();

    const t0 = Date.now();
    let settledAt = 0;
    const pending = service
      .searchLegislation({ application: 'BrKons', query: 'Datenschutz' }, createMockContext())
      .catch((e: unknown) => {
        settledAt = Date.now();
        return e;
      });
    await vi.advanceTimersByTimeAsync(240_000);
    const err = await pending;

    // Attempt 1 burns 30s and fails; attempt 2 starts after the backoff with under 18s of
    // budget left and is cut off by it — no third attempt, and the whole call lands inside
    // the MCP SDK's 60s request timeout rather than the ~73s four full deadlines would cost.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((err as McpError).code).toBe(JsonRpcErrorCode.Timeout);
    expect(startedAt[1]! - t0).toBeLessThan(35_000);
    // The budget bounds the backoff too, so the call settles on expiry rather than sleeping
    // past it, and the error names which bound it hit rather than echoing the last attempt.
    expect(settledAt - t0).toBeLessThanOrEqual(48_000);
    expect(err).toMatchObject({ data: { deadlineMs: 48_000, reason: 'retry_deadline_exceeded' } });
  });
});

describe('RisService — one search budget shared by the searches a call chains (#85)', () => {
  const service = new RisService('ris-austria-mcp-server/test');
  const ZERO_HITS = rawFixture('search-zero-hits.json');

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  /**
   * A fetch stub that answers the n-th request with `answers[n]`: a zero-hit page after that
   * many milliseconds, an immediate HTTP 503, or (`'hang'`) nothing until its signal aborts.
   * Records when each request started.
   */
  function stubFetch(answers: ReadonlyArray<number | 503 | 'hang'>) {
    const startedAt: number[] = [];
    const fetchMock = vi.fn((_url: unknown, init: { signal?: AbortSignal }) => {
      const answer = answers[startedAt.length] ?? 'hang';
      startedAt.push(Date.now());
      if (answer === 503) return Promise.resolve(new Response('{}', { status: 503 }));
      return new Promise<Response>((resolve, reject) => {
        if (init.signal?.aborted) {
          reject(init.signal.reason as Error);
          return;
        }
        const timer =
          answer === 'hang'
            ? undefined
            : setTimeout(() => {
                resolve(new Response(ZERO_HITS));
              }, answer);
        init.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(init.signal?.reason as Error);
        });
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    return { fetchMock, startedAt };
  }

  it.each([200, 500])(
    'reserves time for the gazette after a stalled provision search (HTTP %i), once per chain',
    async (status) => {
      vi.useFakeTimers();
      const { fetchMock } = stubFetch([7000, 'hang']);
      fetchMock.mockImplementationOnce((_url, init) =>
        Promise.resolve(
          new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('{'));
                init.signal?.addEventListener('abort', () => controller.error(init.signal?.reason));
              },
            }),
            { status },
          ),
        ),
      );
      const budget: SharedSearchBudget = { firstSearchReserveMs: 8000 };
      const ctx = createMockContext();
      const pending = service
        .searchLegislation({ application: 'BrKons', gazetteNumber: '51/1991' }, ctx, budget)
        .catch((e: unknown) => e);
      const settled = vi.fn();
      const completed = pending.then(settled);
      await vi.advanceTimersByTimeAsync(40_000);
      expect(settled).toHaveBeenCalledOnce();
      await completed;
      expect(await pending).toMatchObject({ code: JsonRpcErrorCode.Timeout });
      const gazette = service.searchGazette(
        { application: 'BgblPdf', number: '51/1991' },
        ctx,
        budget,
      );
      await vi.advanceTimersByTimeAsync(7000);
      expect(await gazette).toMatchObject({ total: 0 });
      const last = service
        .searchGazette({ application: 'BgblPdf', number: '51/1991' }, ctx, budget)
        .catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(1000);
      expect(await last).toMatchObject({ code: JsonRpcErrorCode.Timeout });
      expect(fetchMock).toHaveBeenCalledTimes(3);
    },
  );

  /** Run a zero-hit legislation search, then a second one, both under `budget`. */
  function chainedSearches(budget: SharedSearchBudget, ctx = createMockContext()) {
    return (async () => {
      const first = await service.searchLegislation(
        { application: 'BrKons', title: 'VwGVG 2014' },
        ctx,
        budget,
      );
      expect(first.total).toBe(0);
      return await service.searchLegislation(
        { application: 'BrKons', title: 'VwGVG' },
        ctx,
        budget,
      );
    })();
  }

  it('runs a later search on what the earlier one left, so the pair settles inside one budget', async () => {
    // The first search answers, empty, late in the budget; the second never answers. Each on
    // its own budget, the second would wait out its whole fetch deadline past the client's 60s.
    const { fetchMock, startedAt } = stubFetch([39_000, 'hang']);
    vi.useFakeTimers();
    const t0 = Date.now();
    let settledAt = 0;
    const pending = chainedSearches({}).catch((e: unknown) => {
      settledAt = Date.now();
      return e;
    });
    await vi.advanceTimersByTimeAsync(120_000);
    const err = await pending;

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(startedAt[1]! - t0).toBe(39_000);
    expect(settledAt - t0).toBe(48_000);
    expect(err).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { reason: 'retry_deadline_exceeded' },
    });
  });

  it('bounds a later search’s retry ladder by the shared remainder too', async () => {
    // The second search fails transiently on every attempt. Its backoff (1.5s, 3s, 6s with the
    // jitter pinned to its midpoint) has only the 9s the first search left, so the third wait
    // would outlast it: the ladder fails on the shared deadline after three attempts instead of
    // running all four on a fresh budget and reporting the 503.
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    try {
      const { fetchMock } = stubFetch([39_000, 503, 503, 503, 503]);
      vi.useFakeTimers();
      const t0 = Date.now();
      let settledAt = 0;
      const pending = chainedSearches({}).catch((e: unknown) => {
        settledAt = Date.now();
        return e;
      });
      await vi.advanceTimersByTimeAsync(120_000);
      const err = await pending;

      expect(err).toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        data: { reason: 'retry_deadline_exceeded' },
      });
      expect(fetchMock).toHaveBeenCalledTimes(4);
      expect(settledAt - t0).toBe(43_500);
    } finally {
      random.mockRestore();
    }
  });

  it('starts the clock at the first request, so a single search keeps the whole budget', async () => {
    // A budget made before any request (a handler creates it up front) costs that search
    // nothing: its expiry names the same 48s a search without a shared budget gets.
    stubFetch(['hang']);
    vi.useFakeTimers();
    const budget: SharedSearchBudget = {};
    await vi.advanceTimersByTimeAsync(5_000);
    const t0 = Date.now();
    let settledAt = 0;
    const pending = service
      .searchCaseLaw({ court: 'bvwg', decisionType: 'all' }, createMockContext(), budget)
      .catch((e: unknown) => {
        settledAt = Date.now();
        return e;
      });
    await vi.advanceTimersByTimeAsync(120_000);
    const err = await pending;

    expect(budget.startedAt).toBe(t0);
    // The per-attempt fetch deadline (40s) is reached before the 48s budget.
    expect(settledAt - t0).toBe(40_000);
    expect((err as McpError).code).toBe(JsonRpcErrorCode.Timeout);
  });

  it('sends no request once the shared budget is spent', async () => {
    const { fetchMock } = stubFetch([0]);
    const budget: SharedSearchBudget = { startedAt: Date.now() - 48_000 };
    const err = await service
      .searchGazette(
        { application: 'Lgbl', number: '158/2013', state: 'tirol' },
        createMockContext(),
        budget,
      )
      .catch((e: unknown) => e);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(err).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { deadlineMs: 48_000, reason: 'retry_deadline_exceeded' },
    });
  });

  it.each([
    [
      'searchDrafts',
      (budget: SharedSearchBudget) =>
        service.searchDrafts({ stage: 'review_drafts' }, createMockContext(), budget),
    ],
    [
      'searchAnnouncements',
      (budget: SharedSearchBudget) =>
        service.searchAnnouncements({ collection: 'court_rules' }, createMockContext(), budget),
    ],
  ] as const)('%s runs on the shared budget too (#137)', async (_method, run) => {
    const { fetchMock } = stubFetch([0]);
    const live: SharedSearchBudget = {};
    await expect(run(live)).resolves.toMatchObject({ total: 0 });
    expect(live.startedAt).toBeTypeOf('number');

    const spent = await run({ startedAt: Date.now() - 48_000 }).catch((e: unknown) => e);
    expect(spent).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { reason: 'retry_deadline_exceeded' },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps caller cancellation ahead of a spent budget', async () => {
    stubFetch([0]);
    const controller = new AbortController();
    controller.abort();
    const err = await service
      .searchCaseLaw(
        { caseNumber: '2025-0.934.677', court: 'dok' },
        createMockContext({ signal: controller.signal }),
        { startedAt: Date.now() - 48_000 },
      )
      .catch((e: unknown) => e);

    expect((err as McpError).code).toBe(JsonRpcErrorCode.RequestCancelled);
  });

  it('keeps caller cancellation mid-way through a later search a cancellation, not an expiry', async () => {
    stubFetch([10_000, 'hang']);
    vi.useFakeTimers();
    const controller = new AbortController();
    const pending = chainedSearches({}, createMockContext({ signal: controller.signal })).catch(
      (e: unknown) => e,
    );
    await vi.advanceTimersByTimeAsync(20_000);
    controller.abort();
    await vi.advanceTimersByTimeAsync(60_000);
    const err = await pending;

    expect(err).toMatchObject({
      code: JsonRpcErrorCode.RequestCancelled,
      data: { errorSource: 'FetchAborted' },
    });
  });
});

describe('RisService.fetchDocumentContent — upstream classification and retry budget', () => {
  const service = new RisService('ris-austria-mcp-server/test');
  const URL_UNDER_TEST = `${CONTENT_BASE}/Dokumente/Bundesnormen/NOR11013238/NOR11013238.html`;

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  /** Stub the network with one canned non-2xx response, and report the call count. */
  function stubStatus(status: number, body = '<html>error</html>'): ReturnType<typeof vi.fn> {
    const fetchMock = vi.fn(() => Promise.resolve(new Response(body, { status })));
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  it('reclassifies a generic 500 as ServiceUnavailable and spends exactly two attempts', async () => {
    const fetchMock = stubStatus(500);
    const err = await service
      .fetchDocumentContent(URL_UNDER_TEST, createMockContext())
      .catch((e: unknown) => e);

    // #15 — the content path had no envelope-translation catch at all, so an unclassified
    // 5xx reached ris_get_document as a bare InternalError with no reason or recovery.
    expect((err as McpError).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect((err as McpError).data?.status).toBe(500);
    // #21 — the raised per-attempt deadline is only affordable at two attempts; four would
    // spend ~93s and blow past the MCP SDK's 60s default request timeout.
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('leaves a 404 as NotFound and does not retry it', async () => {
    const fetchMock = stubStatus(404);
    const err = await service
      .fetchDocumentContent(URL_UNDER_TEST, createMockContext())
      .catch((e: unknown) => e);

    // The reclassification is gated on status ≥ 500 — a mistyped document number must stay
    // NotFound so ris_get_document can report document_not_found.
    expect((err as McpError).code).toBe(JsonRpcErrorCode.NotFound);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('classifies a caller abort as RequestCancelled without retrying', async () => {
    const { fetchMock, signal } = stubCallerAbort();
    const err = await service
      .fetchDocumentContent(URL_UNDER_TEST, createMockContext({ signal }))
      .catch((e: unknown) => e);

    expect((err as McpError).code).toBe(JsonRpcErrorCode.RequestCancelled);
    expect((err as McpError).data?.errorSource).toBe('FetchAborted');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not retry an HTTP 501 content response', async () => {
    const fetchMock = stubStatus(501);
    const error = await service
      .fetchDocumentContent(URL_UNDER_TEST, createMockContext())
      .catch((error: unknown) => error);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { status: 501, retryable: false },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  /**
   * Run one content fetch against a fetch stub with fake timers, so a retry's backoff elapses
   * without a real sleep. Resolves to the settled error.
   */
  async function fetchFailure(fetchMock: ReturnType<typeof vi.fn>): Promise<McpError> {
    vi.stubGlobal('fetch', fetchMock);
    vi.useFakeTimers();
    const pending = service
      .fetchDocumentContent(URL_UNDER_TEST, createMockContext())
      .catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(60_000);
    return (await pending) as McpError;
  }

  /** The content CDN's bot-check page as captured live from www.ris.bka.gv.at (2026-10-24). */
  const SECURITY_CHECK = rawFixture('error-503-security-check.html');

  it('keeps a 503 without the bot-check page retryable — the cold-render tail', async () => {
    // The CDN also answers 503 when a cold render outruns it, and a second attempt can be
    // served from the cache the first one warmed — so a 503 alone never decides.
    const fetchMock = vi.fn(() =>
      Promise.resolve(new Response('<html>Service Unavailable</html>', { status: 503 })),
    );
    const err = await fetchFailure(fetchMock);

    expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(err.data?.reason).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['as captured (stylesheets and images trimmed)', SECURITY_CHECK],
    // The live page is about 30.7 KB (it echoes the request path), past the error-body scan, so only its first 500 bytes are
    // captured — the marker has to sit inside that head.
    [
      'at the live page size',
      SECURITY_CHECK.replace(
        '/* stylesheet trimmed */',
        `/*${' '.repeat(30_590 - SECURITY_CHECK.length)}*/`,
      ),
    ],
  ])(
    'classifies a 503 bot-check page %s as content_host_blocked, in one attempt',
    async (_label, body) => {
      const fetchMock = vi.fn(() => Promise.resolve(new Response(body, { status: 503 })));
      const err = await fetchFailure(fetchMock);

      expect(err).toBeInstanceOf(McpError);
      expect(err.code).toBe(JsonRpcErrorCode.ConfigurationError);
      expect(err.data).toMatchObject({ reason: 'content_host_blocked', retryable: false });
      expect(err.message).toContain('https://www.ris.bka.gv.at');
      // A challenge answers every request the same way, so a retry only spends the budget.
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it('classifies the bot-check page when it arrives on the retry', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('<html>Service Unavailable</html>', { status: 503 }))
      .mockResolvedValueOnce(new Response(SECURITY_CHECK, { status: 503 }));
    const err = await fetchFailure(fetchMock);

    expect(err.code).toBe(JsonRpcErrorCode.ConfigurationError);
    expect(err.data?.reason).toBe('content_host_blocked');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('logs a fetched rendition by file name, never by URL', async () => {
    stubStatus(200, '<p>Body</p>');
    const ctx = createMockContext();
    await service.fetchDocumentContent(URL_UNDER_TEST, ctx);
    const record = (ctx.log as MockContextLogger).calls.find(
      (call) => call.msg === 'RIS content fetched',
    );
    expect(record?.data).toEqual({ byteSize: 11, file: 'NOR11013238.html' });
  });
});

describe('RisService.fetchDocumentBytes — byte ceiling and one deadline (#97)', () => {
  const service = new RisService('ris-austria-mcp-server/test');
  const PDF_URL = `${DEFAULT_CONTENT_HOST}/Dokumente/Mrp/MRP_20261021_67/MRP_20261021_67.pdf`;
  const PDF = new Uint8Array(
    readFileSync(
      new URL('../../fixtures/ris/document-begut-companion-text-layer.pdf', import.meta.url),
    ),
  );
  const LIMITS = { deadlineMs: 38_000, maxBytes: 1_000 };

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  /** A 200 whose body streams `chunks` chunks of `chunkBytes` zero bytes, counting each pull. */
  function streamedResponse(chunkBytes: number, chunks: number, headers?: Record<string, string>) {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled === chunks) {
          controller.close();
          return;
        }
        pulled += 1;
        controller.enqueue(new Uint8Array(chunkBytes));
      },
    });
    return {
      pulled: () => pulled,
      response: new Response(body, { status: 200, ...(headers !== undefined && { headers }) }),
    };
  }

  it('returns the rendition’s bytes whole under the ceiling, in one request', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response(PDF, { status: 200 })));
    vi.stubGlobal('fetch', fetchMock);
    const ctx = createMockContext();

    const fetched = await service.fetchDocumentBytes(PDF_URL, ctx, {
      deadlineMs: 38_000,
      maxBytes: 16 * 1024 * 1024,
    });

    expect(fetched.url).toBe(PDF_URL);
    expect(fetched.bytes).toEqual(PDF);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const record = (ctx.log as MockContextLogger).calls.find(
      (call) => call.msg === 'RIS content fetched',
    );
    expect(record?.data).toEqual({ byteSize: 21_183, file: 'MRP_20261021_67.pdf' });
  });

  it('fails a body declared over the ceiling before reading any of it, without a retry', async () => {
    const streamed = streamedResponse(100, 50, { 'content-length': '5000' });
    const fetchMock = vi.fn(() => Promise.resolve(streamed.response));
    vi.stubGlobal('fetch', fetchMock);

    const err = await service
      .fetchDocumentBytes(PDF_URL, createMockContext(), LIMITS)
      .catch((e: unknown) => e);

    expect(err).toMatchObject({ data: { reason: 'content_too_large', maxBytes: 1_000 } });
    // Only the stream's own read-ahead runs — none of the 50 chunks is read into a buffer.
    expect(streamed.pulled()).toBeLessThan(5);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('stops reading a body that streams past the ceiling at the chunk that crosses it', async () => {
    // No Content-Length, so the ceiling has to hold while the body streams.
    const streamed = streamedResponse(100, 1_000);
    const fetchMock = vi.fn(() => Promise.resolve(streamed.response));
    vi.stubGlobal('fetch', fetchMock);

    const err = await service
      .fetchDocumentBytes(PDF_URL, createMockContext(), LIMITS)
      .catch((e: unknown) => e);

    expect(err).toMatchObject({ data: { reason: 'content_too_large', maxBytes: 1_000 } });
    // 11 chunks cross 1,000 bytes; the body's own read-ahead may pull a few more, never the rest.
    expect(streamed.pulled()).toBeLessThan(20);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('accepts a body of exactly the ceiling', async () => {
    const streamed = streamedResponse(100, 10);
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(streamed.response)),
    );

    const fetched = await service.fetchDocumentBytes(PDF_URL, createMockContext(), LIMITS);

    expect(fetched.bytes.byteLength).toBe(1_000);
  });

  it('leaves a 404 as NotFound and does not retry it', async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(new Response('<html>404</html>', { status: 404 })),
    );
    vi.stubGlobal('fetch', fetchMock);

    const err = await service
      .fetchDocumentBytes(PDF_URL, createMockContext(), LIMITS)
      .catch((e: unknown) => e);

    expect((err as McpError).code).toBe(JsonRpcErrorCode.NotFound);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries a 5xx once, inside the deadline', async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(new Response('<html>Service Unavailable</html>', { status: 503 })),
    );
    vi.stubGlobal('fetch', fetchMock);
    vi.useFakeTimers();

    const pending = service
      .fetchDocumentBytes(PDF_URL, createMockContext(), LIMITS)
      .catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(60_000);
    const err = (await pending) as McpError;

    expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('settles a host that never answers within deadlineMs, across both attempts', async () => {
    const fetchMock = vi.fn(
      (_url: unknown, init: { signal?: AbortSignal }) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            reject(init.signal?.reason as Error);
          });
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    vi.useFakeTimers();

    const t0 = Date.now();
    let settledAt = 0;
    const pending = service
      .fetchDocumentBytes(PDF_URL, createMockContext(), { deadlineMs: 30_000, maxBytes: 1_000 })
      .catch((e: unknown) => {
        settledAt = Date.now();
        return e;
      });
    await vi.advanceTimersByTimeAsync(120_000);
    const err = (await pending) as McpError;

    expect(err.code).toBe(JsonRpcErrorCode.Timeout);
    // The first attempt times out at the per-attempt bound; the second runs on what is left
    // of the deadline instead of a fresh per-attempt bound.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(settledAt - t0).toBeLessThanOrEqual(30_000);
  });

  it('classifies a caller abort as RequestCancelled without retrying', async () => {
    const { fetchMock, signal } = stubCallerAbort();

    const err = await service
      .fetchDocumentBytes(PDF_URL, createMockContext({ signal }), LIMITS)
      .catch((e: unknown) => e);

    expect((err as McpError).code).toBe(JsonRpcErrorCode.RequestCancelled);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('refuses a URL outside the content allowlist before any request', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const err = await service
      .fetchDocumentBytes('https://example.com/Dokumente/x.pdf', createMockContext(), LIMITS)
      .catch((e: unknown) => e);

    expect((err as McpError).code).toBe(JsonRpcErrorCode.ValidationError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('RisService — redirects RIS answers with', () => {
  const service = new RisService('ris-austria-mcp-server/test');
  const CONTENT_URL = `${DEFAULT_CONTENT_HOST}/Dokumente/Bundesnormen/NOR11013238/NOR11013238.html`;
  const PDF_URL = `${DEFAULT_CONTENT_HOST}/Dokumente/Mrp/MRP_20261021_67/MRP_20261021_67.pdf`;
  /** `fetchWithTimeout`'s hop limit without `rejectPrivateIPs`: the first request plus 127 hops. */
  const LOOP_REQUESTS = 128;

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  /** Stub the network with a 302 that points every request back at the URL it was sent to. */
  function stubRedirectLoop(): ReturnType<typeof vi.fn> {
    const fetchMock = vi.fn((target: unknown) =>
      Promise.resolve(new Response(null, { status: 302, headers: { Location: String(target) } })),
    );
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  /** Settle `run` under fake timers, so a retry's backoff elapses without a real sleep. */
  async function settle(run: () => Promise<unknown>): Promise<unknown> {
    vi.useFakeTimers();
    const pending = run().catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(60_000);
    return await pending;
  }

  it('follows a redirect to the document it names', async () => {
    const moved = `${DEFAULT_CONTENT_HOST}/Dokumente/Bundesnormen/NOR11013238/moved.html`;
    const fetchMock = vi.fn((target: unknown) =>
      Promise.resolve(
        String(target) === CONTENT_URL
          ? new Response(null, { status: 301, headers: { Location: moved } })
          : new Response('<p>§ 1</p>', { status: 200, headers: { 'content-type': 'text/html' } }),
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const content = await service.fetchDocumentContent(CONTENT_URL, createMockContext());

    expect(content.text).toBe('<p>§ 1</p>');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('reports a search redirect loop as an upstream fault, walked once and never retried', async () => {
    // The framework ends the chain as ValidationError too_many_redirects, a refusal of the
    // URL it was handed. This service built that URL, so the loop is RIS's: the tools map a
    // ValidationError to a caller-fault reason (invalid_query, a not-found lookup) and a
    // ServiceUnavailable to upstream_error.
    const fetchMock = stubRedirectLoop();

    const err = await settle(() =>
      service.searchLegislation(
        { application: 'BrKons', query: 'Datenschutz' },
        createMockContext(),
      ),
    );

    expect(err).toBeInstanceOf(McpError);
    expect(err).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { maxRedirects: 127, reason: 'too_many_redirects', retryable: false },
      message: 'RIS at https://data.bka.gv.at answered with a redirect loop.',
    });
    // The framework's hint asks for the final URL directly, which no tool input can supply.
    expect((err as McpError).data?.recovery).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(LOOP_REQUESTS);
  });

  it('reports a content redirect loop the same way, without the second attempt', async () => {
    const fetchMock = stubRedirectLoop();

    const err = await settle(() => service.fetchDocumentContent(CONTENT_URL, createMockContext()));

    expect(err).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'too_many_redirects', retryable: false },
    });
    expect((err as McpError).data?.recovery).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(LOOP_REQUESTS);
  });

  it('reports a PDF redirect loop the same way, without the second attempt', async () => {
    const fetchMock = stubRedirectLoop();

    const err = await settle(() =>
      service.fetchDocumentBytes(PDF_URL, createMockContext(), {
        deadlineMs: 38_000,
        maxBytes: 1_000,
      }),
    );

    expect(err).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'too_many_redirects', retryable: false },
    });
    expect(fetchMock).toHaveBeenCalledTimes(LOOP_REQUESTS);
  });

  // The framework refuses a redirect target that is not http(s) as ValidationError invalid_url,
  // the reason it gives a caller-supplied URL. Every URL this service is handed is http(s) (the
  // base URLs are validated as such), so on any fetch the refused target is one RIS redirected to.
  it.each([
    [
      'search',
      'https://data.bka.gv.at',
      () =>
        service.searchLegislation(
          { application: 'BrKons', query: 'Datenschutz' },
          createMockContext(),
        ),
    ],
    [
      'content',
      DEFAULT_CONTENT_HOST,
      () => service.fetchDocumentContent(CONTENT_URL, createMockContext()),
    ],
    [
      'PDF',
      DEFAULT_CONTENT_HOST,
      () =>
        service.fetchDocumentBytes(PDF_URL, createMockContext(), {
          deadlineMs: 38_000,
          maxBytes: 1_000,
        }),
    ],
  ])(
    'reports a %s redirect to a non-HTTP target as an upstream fault, never retried',
    async (_label, origin, run) => {
      const fetchMock = vi.fn(() =>
        Promise.resolve(
          new Response(null, { status: 302, headers: { Location: 'ftp://ris.example.test/x' } }),
        ),
      );
      vi.stubGlobal('fetch', fetchMock);

      const err = await settle(run);

      expect(err).toBeInstanceOf(McpError);
      // The framework's message and hint ask the caller for an http(s) URL ("Only HTTP and HTTPS
      // URLs are allowed."), which no tool input can supply, so neither reaches the error.
      expect(err).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'invalid_url', retryable: false },
        message: `RIS at ${origin} answered with a redirect to a non-HTTP target.`,
      });
      expect((err as McpError).data?.recovery).toBeUndefined();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );
});

describe('init/accessor', () => {
  it('getRisService throws before initialization', () => {
    expect(() => getRisService()).toThrowError(/not initialized/);
  });
});
