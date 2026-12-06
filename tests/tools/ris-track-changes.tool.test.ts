/**
 * @fileoverview Tests for the ris_track_changes tool — deletion-record surfacing, the
 * cross-class changed-document record shape, enrichment (totals/paging/applied window),
 * the zero-hit notice, error-contract mapping, and format() parity. The RIS service module
 * is mocked so the suite is fully offline; success-path fixtures are run through the real
 * normalizer so results stay realistic.
 * @module tests/tools/ris-track-changes.tool.test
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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { toRecord as toCaseLawRecord } from '@/mcp-server/tools/definitions/ris-search-case-law.tool.js';
import { risTrackChanges } from '@/mcp-server/tools/definitions/ris-track-changes.tool.js';
import { parseHistoryResponse } from '@/services/ris/normalizer.js';
import type { RisChange } from '@/services/ris/types.js';

import {
  contentText,
  contractError,
  expectArgumentRejection,
  expectReadBack,
  HOSTILE_TEXT,
  readCommonMark,
  readFormatBlock,
} from './_wire.js';

const { trackChanges } = vi.hoisted(() => ({ trackChanges: vi.fn() }));

vi.mock('@/services/ris/ris-service.js', () => ({
  getRisService: () => ({ trackChanges }),
}));

function fixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`../fixtures/ris/${name}`, import.meta.url), 'utf8'));
}

/** Read a fixture as the raw body text RIS puts on the wire. */
function rawFixture(name: string): string {
  return readFileSync(new URL(`../fixtures/ris/${name}`, import.meta.url), 'utf8');
}

/** Await a handler call expected to reject, and narrow the rejection to an McpError. */
async function captureError(result: unknown | Promise<unknown>): Promise<McpError> {
  const err = await Promise.resolve(result).catch((e: unknown) => e);
  if (!(err instanceof McpError)) throw new Error('unreachable — expected an McpError');
  return err;
}

beforeEach(() => {
  trackChanges.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('risTrackChanges — deletion records', () => {
  it('surfaces deletion records with document_number and deleted_at, alongside changed documents', async () => {
    trackChanges.mockResolvedValue(parseHistoryResponse(fixture('history-with-deleted.json')));
    const ctx = createMockContext({ errors: risTrackChanges.errors });
    const input = risTrackChanges.input.parse({ application: 'BrKons', include_deleted: true });
    const result = await risTrackChanges.handler(input, ctx);

    expect(result.results).toHaveLength(7);
    const deletions = result.results.filter((r) => r.deleted);
    expect(deletions).toHaveLength(5);
    const first = deletions.find((r) => r.document_number === 'NOR30003318');
    expect(first).toBeDefined();
    expect(first?.deleted_at).toBe('2026-06-17T14:46:31');
    expect(first).not.toHaveProperty('imported');
    expect(first?.content_urls).toEqual({});
    // Deletion records carry the issuing Organ too (RawDeletedNode.Organ).
    expect(first?.organ).toBe('BKA');

    const changed = result.results.filter((r) => !r.deleted);
    expect(changed).toHaveLength(2);
  });

  it('renders deleted records distinctly (with the deletion timestamp) in format()', async () => {
    trackChanges.mockResolvedValue(parseHistoryResponse(fixture('history-with-deleted.json')));
    const ctx = createMockContext({ errors: risTrackChanges.errors });
    const input = risTrackChanges.input.parse({ application: 'BrKons', include_deleted: true });
    const result = await risTrackChanges.handler(input, ctx);
    const text = (risTrackChanges.format!(result)[0] as { type: 'text'; text: string }).text;
    expect(text).toContain('NOR30003318 — deleted');
    expect(text).toContain('**Deleted:** yes (2026-06-17T14:46:31)');
  });

  it('renders an explicit "**Deleted:** no" line for a non-deleted changed record', async () => {
    trackChanges.mockResolvedValue(parseHistoryResponse(fixture('history-with-deleted.json')));
    const ctx = createMockContext({ errors: risTrackChanges.errors });
    const input = risTrackChanges.input.parse({ application: 'BrKons', include_deleted: true });
    const result = await risTrackChanges.handler(input, ctx);
    const changed = result.results.find((r) => !r.deleted);
    expect(changed, 'fixture should carry a non-deleted changed record').toBeDefined();
    // Isolate the single deleted:false record so the assertion is unambiguous — content-only
    // clients must see its explicit "no", which the old truthy-gated render dropped entirely.
    const text = (
      risTrackChanges.format!({ results: [changed!] })[0] as { type: 'text'; text: string }
    ).text;
    expect(text).toContain('**Deleted:** no');
    expect(text).not.toContain('**Deleted:** yes');
  });
});

describe('risTrackChanges — changed-document record shape', () => {
  it('maps a changed BrKons document to the cross-class record shape', async () => {
    trackChanges.mockResolvedValue(parseHistoryResponse(fixture('history-with-deleted.json')));
    const ctx = createMockContext({ errors: risTrackChanges.errors });
    const input = risTrackChanges.input.parse({ application: 'BrKons' });
    const result = await risTrackChanges.handler(input, ctx);
    const record = result.results.find((r) => r.document_number === 'NOR40278538');
    expect(record).toBeDefined();
    expect(record?.deleted).toBe(false);
    expect(record?.short_title).toBe('Grundausbildungsverordnung BMLV – M BUO 2017');
    expect(record?.title).toBeUndefined();
    expect(record?.changed).toBe('2026-06-17');
    expect(record?.imported).toBe('2026-06-17T15:50:17');
    expect(record?.published).toBe('2026-06-17');
    expect(record?.document_url).toBe(
      'https://www.ris.bka.gv.at/eli/bgbl/ii/2016/442/P7/NOR40278538',
    );
    expect(record?.content_urls).toEqual({
      xml: 'https://www.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40278538/NOR40278538.xml',
      html: 'https://www.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40278538/NOR40278538.html',
      rtf: 'https://www.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40278538/NOR40278538.rtf',
      pdf: 'https://www.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40278538/NOR40278538.pdf',
    });
    // The fixture's content list carries no Authentisch DataType — authentic_pdf_url must
    // stay genuinely absent, not defaulted.
    expect(record?.authentic_pdf_url).toBeUndefined();
    expect(record?.binding_status).toBe('consolidated_informational');
    expect(record?.organ).toBe('BKA (Bundeskanzleramt)');
  });

  it('applies the same binding_status (per queried application) to every record, deleted or changed', async () => {
    trackChanges.mockResolvedValue(parseHistoryResponse(fixture('history-with-deleted.json')));
    const ctx = createMockContext({ errors: risTrackChanges.errors });
    const input = risTrackChanges.input.parse({ application: 'BrKons', include_deleted: true });
    const result = await risTrackChanges.handler(input, ctx);
    expect(result.results.length).toBeGreaterThan(0);
    for (const record of result.results) {
      expect(record.binding_status).toBe('consolidated_informational');
    }
  });
});

describe('risTrackChanges — enrichment: totals, paging, applied window', () => {
  it('reports total, page, pageSize, application, and the applied changed_from/changed_to window', async () => {
    trackChanges.mockResolvedValue(parseHistoryResponse(fixture('history-with-deleted.json')));
    const ctx = createMockContext({ errors: risTrackChanges.errors });
    const input = risTrackChanges.input.parse({
      application: 'BrKons',
      changed_from: '2026-06-01',
      changed_to: '2026-06-30',
      include_deleted: true,
    });
    await risTrackChanges.handler(input, ctx);
    const enrichment = getEnrichment(ctx);
    // Fixture: total 101, page 1, pageSize 100, 7 entries on this page — 101 > 7, so more
    // pages exist beyond this one.
    expect(enrichment.totalCount).toBe(101);
    expect(enrichment.page).toBe(1);
    expect(enrichment.pageSize).toBe(100);
    expect(enrichment.application).toBe('BrKons');
    expect(enrichment.changedFrom).toBe('2026-06-01');
    expect(enrichment.changedTo).toBe('2026-06-30');
    expect(enrichment.truncated).toBe(true);
  });

  it('omits changedFrom/changedTo from enrichment when the window is not provided', async () => {
    trackChanges.mockResolvedValue(parseHistoryResponse(fixture('history-with-deleted.json')));
    const ctx = createMockContext({ errors: risTrackChanges.errors });
    const input = risTrackChanges.input.parse({ application: 'BrKons' });
    await risTrackChanges.handler(input, ctx);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.changedFrom).toBeUndefined();
    expect(enrichment.changedTo).toBeUndefined();
  });

  it('echoes a reversed changed_from/changed_to window it answers without a RIS request', async () => {
    const ctx = createMockContext({ errors: risTrackChanges.errors });
    const input = risTrackChanges.input.parse({
      application: 'BrKons',
      changed_from: '2026-10-28',
      changed_to: '2026-10-27',
    });
    await risTrackChanges.handler(input, ctx);
    const enrichment = getEnrichment(ctx);
    expect(trackChanges).not.toHaveBeenCalled();
    expect(enrichment.totalCount).toBe(0);
    expect(enrichment.changedFrom).toBe('2026-10-28');
    expect(enrichment.changedTo).toBe('2026-10-27');
  });
});

describe('risTrackChanges — zero-hit notice', () => {
  it('includes the exact-date-window guidance when changed_from/changed_to are set', async () => {
    trackChanges.mockResolvedValue(parseHistoryResponse(fixture('search-zero-hits.json')));
    const ctx = createMockContext({ errors: risTrackChanges.errors });
    const input = risTrackChanges.input.parse({
      application: 'BrKons',
      changed_from: '2020-01-01',
      changed_to: '2020-01-02',
    });
    await risTrackChanges.handler(input, ctx);
    const notice = getEnrichment(ctx).notice as string;
    expect(notice).toContain('0 changes in BrKons between 2020-01-01 and 2020-01-02.');
    expect(notice).toContain("use the search tools' changed_since for coarse recency filtering");
  });

  it('defaults to "the start of the feed" and "now" when the window is omitted', async () => {
    trackChanges.mockResolvedValue(parseHistoryResponse(fixture('search-zero-hits.json')));
    const ctx = createMockContext({ errors: risTrackChanges.errors });
    const input = risTrackChanges.input.parse({ application: 'BrKons' });
    await risTrackChanges.handler(input, ctx);
    const notice = getEnrichment(ctx).notice as string;
    expect(notice).toContain('0 changes in BrKons between the start of the feed and now.');
  });
});

describe('risTrackChanges — error mapping', () => {
  // The handler's `.catch()` re-maps in-band RIS errors surfaced by the service onto this
  // tool's declared contract: a Client error (ValidationError) becomes invalid_query
  // (ValidationError) and a transport/Server error (ServiceUnavailable) becomes
  // upstream_error — each carrying the original RIS message plus reason + recovery on the wire.
  it('maps a service ValidationError rejection to the invalid_query contract error', async () => {
    const upstreamError = validationError("The 'Anwendung' element is invalid.", {
      risApplication: 'BrKons',
    });
    trackChanges.mockRejectedValue(upstreamError);
    const ctx = createMockContext({ errors: risTrackChanges.errors });
    const input = risTrackChanges.input.parse({ application: 'BrKons' });
    const err = await captureError(risTrackChanges.handler(input, ctx));
    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.data).toMatchObject({ reason: 'invalid_query' });
    expect(err.message).toContain("'Anwendung' element is invalid.");
  });

  it('surfaces an out-of-range page as an actionable invalid_query, not an opaque InternalError', async () => {
    // End-to-end across the seam the fix depends on: the REAL service (fetch stubbed with
    // RIS's verbatim HTTP 500 body) must throw the code this tool's unmodified .catch()
    // matches. Mocking the service here instead would assume the very thing under test.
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
    trackChanges.mockImplementation((params, ctx) => realService.trackChanges(params, ctx));

    const err = await contractError(risTrackChanges, {
      application: 'Dsk',
      changed_from: '2026-07-01',
      changed_to: '2026-07-15',
      page: 2,
    });

    // The caller must not be told this server broke — the page number is their input.
    expect(err.code).not.toBe(JsonRpcErrorCode.InternalError);
    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.data).toMatchObject({ reason: 'invalid_query' });
    // RIS's own explanation reaches the caller…
    expect(err.message).toContain('Seitennummer');
    // …alongside this tool's recovery hint, which a contract-less throw would have lost.
    expect(err.data?.recovery).toMatchObject({
      hint: expect.stringContaining('Correct the parameter named in the message'),
    });
    // invalid_query declares no retryable flag — an input error is not worth retrying.
    expect(err.data?.retryable).toBeUndefined();
  });

  it('maps a service ServiceUnavailable rejection to the upstream_error contract error', async () => {
    const upstreamError = serviceUnavailable('RIS returned a non-JSON response.', {});
    trackChanges.mockRejectedValue(upstreamError);
    const ctx = createMockContext({ errors: risTrackChanges.errors });
    const input = risTrackChanges.input.parse({ application: 'BrKons' });
    const err = await captureError(risTrackChanges.handler(input, ctx));
    expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(err.data).toMatchObject({ reason: 'upstream_error', retryable: true });
  });

  it('maps a fetch deadline to upstream_timeout, keeping -32004 on the wire', async () => {
    trackChanges.mockRejectedValue(timeout('fetch GET https://data.bka.gv.at timed out.', {}));
    const err = await contractError(risTrackChanges, { application: 'BrKons' });
    expect(err.code).toBe(JsonRpcErrorCode.Timeout);
    expect(err.data).toMatchObject({ reason: 'upstream_timeout', retryable: true });
    expect(err.data?.recovery).toMatchObject({
      hint: expect.stringContaining('narrow the change window'),
    });
  });
});

describe('risTrackChanges — format() parity', () => {
  it('renders every populated field for both changed and deleted records', async () => {
    trackChanges.mockResolvedValue(parseHistoryResponse(fixture('history-with-deleted.json')));
    const ctx = createMockContext({ errors: risTrackChanges.errors });
    const input = risTrackChanges.input.parse({ application: 'BrKons', include_deleted: true });
    const result = await risTrackChanges.handler(input, ctx);
    const text = (risTrackChanges.format!(result)[0] as { type: 'text'; text: string }).text;
    for (const record of result.results) {
      expect(text).toContain(record.document_number);
      expect(text).toContain(record.binding_status);
      // deleted renders for BOTH states — true → "yes"/"yes (ts)", false → "no" (was truthy-gated).
      expect(text).toContain(`**Deleted:** ${record.deleted ? 'yes' : 'no'}`);
      if (record.short_title !== undefined) expect(text).toContain(record.short_title);
      if (record.organ !== undefined) expect(text).toContain(record.organ);
      if (record.title !== undefined) expect(text).toContain(record.title);
      if (record.changed !== undefined) expect(text).toContain(record.changed);
      if (record.imported !== undefined) expect(text).toContain(record.imported);
      if (record.published !== undefined) expect(text).toContain(record.published);
      if (record.deleted_at !== undefined) expect(text).toContain(record.deleted_at);
      if (record.document_url !== undefined) expect(text).toContain(record.document_url);
      if (record.authentic_pdf_url !== undefined) expect(text).toContain(record.authentic_pdf_url);
      for (const key of ['html', 'pdf', 'rtf', 'xml'] as const) {
        const url = record.content_urls[key];
        if (url !== undefined) expect(text).toContain(url);
      }
    }
  });

  it('renders the empty-page fallback when results is empty', () => {
    const blocks = risTrackChanges.format!({ results: [] });
    expect((blocks[0] as { type: 'text'; text: string }).text).toBe('_No changes on this page._');
  });
});

describe('risTrackChanges — row identity: section label, law id, case numbers (#56)', () => {
  /** Run one call over the wire; return the parsed records by id and the text block per id. */
  async function callWire(fixtureName: string, input: Record<string, unknown>) {
    trackChanges.mockResolvedValue(parseHistoryResponse(fixture(fixtureName)));
    const result = await runToolContract(risTrackChanges, input as never);
    expect(result.isError).not.toBe(true);
    const { results } = risTrackChanges.output.parse(result.structuredContent);
    const text = contentText(result);
    const blockFor = (documentNumber: string) =>
      text.split('\n\n').find((block) => block.includes(`**Document:** ${documentNumber}`)) ?? '';
    return { blockFor, byId: new Map(results.map((r) => [r.document_number, r])) };
  }

  it('keeps deletion rows and other applications’ rows unchanged', async () => {
    const deletions = await callWire('history-with-deleted.json', {
      application: 'BrKons',
      include_deleted: true,
    });
    expect(Object.keys(deletions.byId.get('NOR30003318')!).sort()).toEqual([
      'binding_status',
      'content_urls',
      'deleted',
      'deleted_at',
      'document_number',
      'organ',
    ]);
    // Gr rows carry a Geschaeftszahl, but only Judikatur and Sonstige rows gain case_numbers (#56, #124).
    const gr = await callWire('history-gr.json', { application: 'Gr' });
    expect(Object.keys(gr.byId.get('GEMRE_KA_20914_902_2_2_2026')!).sort()).toEqual([
      'binding_status',
      'changed',
      'content_urls',
      'deleted',
      'document_number',
      'document_url',
      'imported',
      'organ',
      'short_title',
      'title',
    ]);
  });

  it('gives a BrKons row its section label and law id, each on its own line', async () => {
    const { blockFor, byId } = await callWire('history-brkons.json', {
      application: 'BrKons',
      changed_from: '2026-10-16',
      changed_to: '2026-10-17',
    });
    expect(byId.get('NOR40264172')).toMatchObject({
      law_id: '20012655',
      section_label: '§ 16',
      short_title: 'DORA-Vollzugsgesetz',
    });
    expect(blockFor('NOR40264172')).toContain(
      '## NOR40264172\n**Document:** NOR40264172\n**Short title:** DORA-Vollzugsgesetz\n**Section:** § 16\n**Law ID:** 20012655\n',
    );
    // RIS's heading-document label is relayed verbatim; that row's multi-line long title reads
    // back whole on its own line.
    const headingDocument = byId.get('NOR40264174')!;
    expect(headingDocument.section_label).toBe('§ 0');
    expect(headingDocument.title).toContain('\n');
    const block = readCommonMark(blockFor('NOR40264174'));
    expect(block.split('\n\n').slice(0, 3)).toEqual([
      '⟨heading_open⟩',
      'NOR40264174',
      '⟨heading_close⟩',
    ]);
    expect(block).toContain(`⟨strong⟩Title:⟨/strong⟩ ${headingDocument.title}\n`);
    expect(block).toContain('⟨strong⟩Section:⟨/strong⟩ § 0\n');
    expect(byId.get('NOR40264172')).not.toHaveProperty('case_numbers');
  });

  it('gives an LrKons row its section label and law id, Anlage labels included', async () => {
    const { blockFor, byId } = await callWire('history-lrkons.json', { application: 'LrKons' });
    expect(byId.get('LST40036626')).toMatchObject({ law_id: '20001950', section_label: 'Anl. 1' });
    expect(blockFor('LST40036626')).toContain('## LST40036626\n');
    expect(blockFor('LST40036626')).toContain(
      '**Short title:** Geschäftsordnung der Steiermärkischen Landesregierung – GeOLR\n**Section:** Anl. 1\n',
    );
    expect(byId.get('LOO40027136')).toMatchObject({ law_id: '20001395', section_label: '§ 1' });
  });

  it('gives a court-decision row its case numbers and decision date, and heads it by case number', async () => {
    const { blockFor, byId } = await callWire('history-vwgh.json', {
      application: 'Vwgh',
      changed_from: '2026-10-10',
      changed_to: '2026-10-17',
    });
    const row = byId.get('JWR_1983160049_19850221X07')!;
    expect(row).toMatchObject({ case_numbers: ['83/16/0049'], decision_date: '1985-02-21' });
    expect(row.title).toBeUndefined();
    expect(row).not.toHaveProperty('section_label');
    const block = blockFor('JWR_1983160049_19850221X07');
    expect(block).toContain('## 83/16/0049\n');
    expect(block).toContain('**Decided:** 1985-02-21');
    expect(block).toContain('**Document:** JWR_1983160049_19850221X07');
  });

  it('carries the same identity on Justiz rows', async () => {
    const { blockFor, byId } = await callWire('history-justiz.json', { application: 'Justiz' });
    const id = 'JJT_20260820_OLG0639_0100BS00052_26M0000_000';
    expect(byId.get(id)).toMatchObject({
      case_numbers: ['10Bs52/26m'],
      decision_date: '2026-08-20',
    });
    expect(blockFor(id)).toContain('## 10Bs52/26m\n');
  });

  /*
   * A Justiz headnote names every decision it covers in one `;`-joined item, companions in
   * parentheses. The change feed and ris_search_case_law read it through the same normalizer,
   * so a row's case_numbers are the elements the case-law record carries — one splitting rule.
   */
  it('splits a joined Justiz headnote row exactly as ris_search_case_law does', async () => {
    const page = fixture('history-justiz.json') as {
      OgdSearchResult: { OgdDocumentResults: { OgdDocumentReference: unknown[] } };
    };
    const [text] = page.OgdSearchResult.OgdDocumentResults.OgdDocumentReference as {
      Data: { Metadaten: { Judikatur: Record<string, unknown>; Technisch: { ID: string } } };
    }[];
    const headnote = structuredClone(text!);
    headnote.Data.Metadaten.Technisch.ID = 'JJR_19521210_OGH0002_0010OB00948_5200000_001';
    headnote.Data.Metadaten.Judikatur.Dokumenttyp = 'Rechtssatz';
    headnote.Data.Metadaten.Judikatur.Geschaeftszahl = {
      item: '1Ob948/52; 3Ob760/53 (3Ob761/53); 6Ob236/23h',
    };
    page.OgdSearchResult.OgdDocumentResults.OgdDocumentReference = [headnote];
    const changes = parseHistoryResponse(page);
    trackChanges.mockResolvedValue(changes);

    const result = await runToolContract(risTrackChanges, { application: 'Justiz' });
    const { results } = risTrackChanges.output.parse(result.structuredContent);
    const expected = ['1Ob948/52', '3Ob760/53', '3Ob761/53', '6Ob236/23h'];
    expect(results[0]?.case_numbers).toEqual(expected);

    const [change] = changes.changes;
    if (change?.kind !== 'document') throw new Error('expected a changed document');
    expect(toCaseLawRecord(change.hit, 'Justiz').case_numbers).toEqual(expected);

    // The heading names the leading decision and counts the rest; the text still lists all.
    const block = contentText(result);
    expect(block).toContain('## 1Ob948/52 (+3 more)\n**Document:** ');
    expect(block).toContain(`**Case numbers:** ${expected.join(', ')}`);
  });

  it('keeps a long headnote row’s heading to its leading decision', () => {
    const caseNumbers = Array.from({ length: 52 }, (_, i) => `${i + 1}Ob${i + 1}/52`);
    const text = (
      risTrackChanges.format!({
        results: [
          {
            binding_status: 'decision',
            case_numbers: caseNumbers,
            content_urls: {},
            deleted: false,
            document_number: 'JJR_X',
          },
        ],
      })[0] as { type: 'text'; text: string }
    ).text;
    const [heading] = text.split('\n');
    expect(heading).toBe('## 1Ob1/52 (+51 more)');
    expect(text).toContain(`**Case numbers:** ${caseNumbers.join(', ')}`);
  });

  it('describes case_numbers in the case-law vocabulary — a headnote row lists every decision', () => {
    const field = risTrackChanges.output.shape.results.element.shape.case_numbers;
    expect(field.description).toContain('one per element in upstream order');
    expect(field.description).toContain('a headnote row lists every decision it covers');
  });

  it('states case numbers and labels on their own line when the heading cannot carry them', () => {
    const base = {
      binding_status: 'decision',
      content_urls: {},
      deleted: false,
    } as const;
    const text = (
      risTrackChanges.format!({
        results: [
          { ...base, document_number: 'A', title: 'Normenliste DSG', case_numbers: ['1 Ob 2/26x'] },
          { ...base, document_number: 'B', section_label: '§ 3', law_id: '20000001' },
        ],
      })[0] as { type: 'text'; text: string }
    ).text;
    // One case number names the heading alone; a title never does.
    expect(text).toContain(
      '## 1 Ob 2/26x\n**Title:** Normenliste DSG\n**Document:** A\n**Binding:**',
    );
    expect(text).toContain('## B\n**Document:** B\n**Section:** § 3\n**Law ID:** 20000001');
  });
});

describe('risTrackChanges — in-force window on consolidated-law rows (#69)', () => {
  /** Run one call over the wire; return the parsed records by id and the text block per id. */
  async function callWire(payload: unknown, input: Record<string, unknown>) {
    trackChanges.mockResolvedValue(parseHistoryResponse(payload));
    const result = await runToolContract(risTrackChanges, input as never);
    expect(result.isError).not.toBe(true);
    const { results } = risTrackChanges.output.parse(result.structuredContent);
    const text = contentText(result);
    const blockFor = (documentNumber: string) =>
      text.split('\n\n').find((block) => block.includes(`**Document:** ${documentNumber}`)) ?? '';
    return { blockFor, byId: new Map(results.map((r) => [r.document_number, r])), text };
  }

  /** history-brkons.json with fields of one record's BrKons node replaced. */
  function brkonsWith(documentNumber: string, fields: Record<string, string>): unknown {
    const page = structuredClone(fixture('history-brkons.json')) as {
      OgdSearchResult: {
        OgdDocumentResults: {
          OgdDocumentReference: {
            Data: {
              Metadaten: {
                Bundesrecht: { BrKons: Record<string, string> };
                Technisch: { ID: string };
              };
            };
          }[];
        };
      };
    };
    const ref = page.OgdSearchResult.OgdDocumentResults.OgdDocumentReference.find(
      (candidate) => candidate.Data.Metadaten.Technisch.ID === documentNumber,
    );
    if (ref === undefined) throw new Error(`No record ${documentNumber}`);
    Object.assign(ref.Data.Metadaten.Bundesrecht.BrKons, fields);
    return page;
  }

  it('carries a BrKons row’s in-force window, rendered from → until right after the law id', async () => {
    const { blockFor, byId } = await callWire(fixture('history-brkons.json'), {
      application: 'BrKons',
    });
    expect(byId.get('NOR40264172')).toMatchObject({
      in_force_from: '2025-01-17',
      in_force_until: '2026-10-16',
      law_id: '20012655',
      section_label: '§ 16',
      short_title: 'DORA-Vollzugsgesetz',
    });
    const view = byId.get('NOR40264172')!.document_url;
    expect(blockFor('NOR40264172').split('\n')).toEqual([
      '## NOR40264172',
      '**Document:** NOR40264172',
      '**Short title:** DORA-Vollzugsgesetz',
      '**Section:** § 16',
      '**Law ID:** 20012655',
      '**In force:** 2025-01-17 → 2026-10-16',
      '**Organ:** BKA (Bundeskanzleramt)',
      '**Binding:** consolidated_informational',
      '**Changed:** 2026-10-16 | **Imported:** 2026-10-16T16:15:34 | **Published:** 2024-07-23',
      '**Deleted:** no',
      `**RIS view:** [${view}](<${view}>)`,
      expect.stringMatching(/^\*\*Text:\*\* \[HTML\]\(<https:/u),
    ]);
  });

  it('renders a row with no end date as "→ no end date", never as still in force', async () => {
    const { blockFor, byId, text } = await callWire(fixture('history-lrkons.json'), {
      application: 'LrKons',
    });
    const future = byId.get('LST40036626')!;
    expect(future.in_force_from).toBe('2027-01-01');
    expect(future).not.toHaveProperty('in_force_until');
    expect(blockFor('LST40036626')).toContain('\n**In force:** 2027-01-01 → no end date\n');
    expect(blockFor('LOO40027136')).toContain('\n**In force:** 2026-10-16 → no end date\n');
    expect(text).not.toMatch(/still in force/iu);
  });

  // NOR40113657 (PAG § 36) starts on 9000-01-01; its predecessor NOR40113654 ends then.
  it.each([
    {
      id: 'NOR40264172',
      fields: { Ausserkrafttretensdatum: '9000-01-01', Inkrafttretensdatum: '2010-01-01' },
      window: { in_force_from: '2010-01-01', in_force_until: '9000-01-01' },
      line: '**In force:** 2010-01-01 → 9000-01-01',
    },
    {
      id: 'NOR40264174',
      fields: { Inkrafttretensdatum: '9000-01-01' },
      window: { in_force_from: '9000-01-01' },
      line: '**In force:** 9000-01-01 → no end date',
    },
    {
      id: 'NOR40264172',
      fields: { Ausserkrafttretensdatum: '2026-12-31', Inkrafttretensdatum: '' },
      window: { in_force_until: '2026-12-31' },
      line: '**In force:** unknown → 2026-12-31',
    },
  ])('relays the RIS window verbatim as "$line"', async ({ id, fields, window, line }) => {
    const { blockFor, byId } = await callWire(brkonsWith(id, fields), { application: 'BrKons' });
    const row = byId.get(id)!;
    expect({
      ...(row.in_force_from !== undefined && { in_force_from: row.in_force_from }),
      ...(row.in_force_until !== undefined && { in_force_until: row.in_force_until }),
    }).toStrictEqual(window);
    expect(blockFor(id).split('\n')).toContain(line);
  });

  it('gives deletion rows and other applications’ rows no in-force keys or line', async () => {
    const deletions = await callWire(fixture('history-with-deleted.json'), {
      application: 'BrKons',
      include_deleted: true,
    });
    expect(deletions.byId.get('NOR40234331')).toMatchObject({
      in_force_from: '2021-05-26',
      in_force_until: '2026-06-16',
    });
    const deletion = deletions.byId.get('NOR30003318')!;
    expect(deletion).not.toHaveProperty('in_force_from');
    expect(deletion).not.toHaveProperty('in_force_until');
    expect(deletions.blockFor('NOR30003318')).not.toContain('**In force:**');

    // Gr metadata carries an Inkrafttretensdatum (2026-10-16); only consolidated-law rows relay it.
    for (const [name, application, id] of [
      ['history-gr.json', 'Gr', 'GEMRE_KA_20914_902_2_2_2026'],
      ['history-vwgh.json', 'Vwgh', 'JWR_1983160049_19850221X07'],
    ] as const) {
      const other = await callWire(fixture(name), { application });
      const row = other.byId.get(id)!;
      expect(row).not.toHaveProperty('in_force_from');
      expect(row).not.toHaveProperty('in_force_until');
      expect(other.blockFor(id)).not.toBe('');
      expect(other.text).not.toContain('**In force:**');
    }
  });

  it('states the in-force rule and the 9000-01-01 placeholder in both field descriptions', () => {
    const { shape } = risTrackChanges.output.shape.results.element;
    for (const field of [shape.in_force_from, shape.in_force_until]) {
      expect(field.description).toContain('9000-01-01');
      expect(field.description).toContain(
        'in force on date D when in_force_from ≤ D and in_force_until is absent or ≥ D',
      );
    }
    expect(shape.in_force_until.description).not.toMatch(/still in force|absent while in force/iu);
  });
});

describe('risTrackChanges — content[] reads back the RIS strings (#79)', () => {
  const BASE = 'https://ogd.ris.bka.gv.at/Dokumente/Bundesnormen/NOR_1';
  const changes: RisChange[] = [
    {
      hit: {
        changed: HOSTILE_TEXT.listOpener,
        contentReferences: [],
        contentUrls: {
          authentic: `${BASE}/NOR_1.pdfsig`,
          html: `${BASE}/NOR_(1).html`,
          pdf: `${BASE}/NOR_*1*.pdf`,
          rtf: `${BASE}/NOR_1.rtf`,
          xml: `${BASE}/NOR_1.xml`,
        },
        documentNumber: 'NOR_~~1~~',
        documentUrl:
          'https://ogd.ris.bka.gv.at/Dokument.wxe?Abfrage=Bundesnormen&Dokumentnummer=NOR_1',
        imported: '*2026-10-16T16:15:34*',
        metadata: {
          celexReferences: [],
          controller: 'Bundesrecht',
          inForceFrom: '_2026_',
          inForceUntil: '`9000`',
          indexes: [],
          lawId: '*20000001*',
          sectionLabel: HOSTILE_TEXT.pipeAndBackslash,
          shortTitle: HOSTILE_TEXT.inline,
          title: HOSTILE_TEXT.multiLineTitle,
        },
        organ: HOSTILE_TEXT.blockMarkers,
        published: '~~2024~~',
      },
      kind: 'document',
    },
    {
      hit: {
        contentReferences: [],
        contentUrls: {},
        documentNumber: 'JWR_X',
        metadata: {
          caseNumbers: [HOSTILE_TEXT.inline, HOSTILE_TEXT.listOpener],
          controller: 'Judikatur',
          decisionDate: '<b>1985</b>',
          indexes: [],
          legalAreas: [],
          normsCited: [],
        },
      },
      kind: 'document',
    },
    {
      hit: {
        contentReferences: [],
        contentUrls: {},
        documentNumber: 'UPTS_X',
        imported: '_2026-11-12_ [x](y)',
        metadata: {
          caseNumbers: ['`2026-0.647.799/UPTS`'],
          controller: 'Sonstige',
          decisionDate: '~~2026-11-03~~',
          issuers: [],
          normsCited: [],
        },
      },
      kind: 'document',
    },
    {
      kind: 'deleted',
      record: { deletedAt: '*2026*', documentNumber: '`DEL`', organ: '# Organ' },
    },
  ];

  async function run() {
    trackChanges.mockResolvedValue({ changes, page: 1, pageSize: 20, total: 4 });
    const result = await runToolContract(risTrackChanges, {
      application: 'BrKons',
      include_deleted: true,
    });
    expect(result.isError).not.toBe(true);
    return { result, ...risTrackChanges.output.parse(result.structuredContent) };
  }

  it('reads back every string verbatim and every URL as a link destination', async () => {
    const { result, results } = await run();
    expectReadBack(result, results);
  });

  it('heads a row by its lead case number, else its document number — never by a title', async () => {
    const { result } = await run();
    expect(readFormatBlock(result).headings).toEqual([
      'NOR_~~1~~',
      `${HOSTILE_TEXT.inline} (+1 more)`,
      '`2026-0.647.799/UPTS`',
      '`DEL` — deleted',
    ]);
  });

  it('puts the title, short title, and section on their own lines, case numbers past one', async () => {
    const { result } = await run();
    const { parts } = readFormatBlock(result);
    // Each record's paragraph follows its heading.
    const [law, decision] = parts.flatMap((part, i) =>
      parts[i - 1] === '⟨heading_close⟩' ? [part] : [],
    );
    expect(law!.split('\n').slice(0, 7)).toEqual([
      `⟨strong⟩Title:⟨/strong⟩ ${HOSTILE_TEXT.multiLineTitle.split('\n')[0]}`,
      HOSTILE_TEXT.multiLineTitle.split('\n')[1],
      HOSTILE_TEXT.multiLineTitle.split('\n')[2],
      '⟨strong⟩Document:⟨/strong⟩ NOR_~~1~~',
      `⟨strong⟩Short title:⟨/strong⟩ ${HOSTILE_TEXT.inline}`,
      `⟨strong⟩Section:⟨/strong⟩ ${HOSTILE_TEXT.pipeAndBackslash}`,
      '⟨strong⟩Law ID:⟨/strong⟩ *20000001*',
    ]);
    expect(decision!.split('\n').slice(0, 2)).toEqual([
      '⟨strong⟩Document:⟨/strong⟩ JWR_X',
      `⟨strong⟩Case numbers:⟨/strong⟩ ${HOSTILE_TEXT.inline}, ${HOSTILE_TEXT.listOpener}`,
    ]);
  });
});

// Verbatim live RIS History payloads captured 2026-12-06 covering Sonstige and Geaendert-less applications.
const LIVE_HISTORY_UPTS = {
  OgdSearchResult: {
    OgdDocumentResults: {
      Hits: { '@pageNumber': '1', '@pageSize': '10', '#text': '2' },
      OgdDocumentReference: [
        {
          Data: {
            Metadaten: {
              Technisch: {
                ID: 'UPTS_20261103_2026_0_647_799_UPTS_MFG',
                Applikation: 'Upts',
                Organ: 'BKA (Bundeskanzleramt)',
                ImportTimestamp: '2026-11-12T13:56:14',
              },
              Allgemein: {
                DokumentUrl:
                  'https://ogd.ris.bka.gv.at/Dokument.wxe?Abfrage=Upts&Dokumentnummer=UPTS_20261103_2026_0_647_799_UPTS_MFG',
              },
              Sonstige: {
                Schlagworte:
                  'Geldbuße; verspätete Übermittlung; Rechenschaftsbericht; verspätete Spendenmeldung; Geldspende; erstmaliger Verstoß',
                Upts: {
                  Partei: 'Andere Parteien',
                  GZ: '2026-0.647.799/UPTS/MFG',
                  Norm: 'PartG §2 Z1 \r\nPartG §2 Z5 \r\nPartG §5 Abs1 \r\nPartG §5 Abs2 \r\nPartG §5 Abs4a Z3 \r\nPartG §5 Abs7 \r\nPartG §6 Abs2 \r\nPartG §11 Abs1 \r\nPartG §11 Abs8 \r\nPartG §12 Abs1 \r\nPartG §12 Abs3 \r\nPartG §12 Abs5',
                  Entscheidungsdatum: '2026-11-03',
                },
              },
            },
            Dokumentliste: {
              ContentReference: {
                ContentType: 'MainDocument',
                Name: 'Hauptdokument',
                Urls: {
                  ContentUrl: {
                    DataType: 'Pdf',
                    Url: 'https://ogd.ris.bka.gv.at/Dokumente/Upts/UPTS_20261103_2026_0_647_799_UPTS_MFG/UPTS_20261103_2026_0_647_799_UPTS_MFG.pdf',
                  },
                },
              },
            },
          },
        },
        {
          Data: {
            Metadaten: {
              Technisch: {
                ID: 'UPTS_20261103_2026_0_495_016_UPTS_KPÖ',
                Applikation: 'Upts',
                Organ: 'BKA (Bundeskanzleramt)',
                ImportTimestamp: '2026-11-12T13:44:54',
              },
              Allgemein: {
                DokumentUrl:
                  'https://ogd.ris.bka.gv.at/Dokument.wxe?Abfrage=Upts&Dokumentnummer=UPTS_20261103_2026_0_495_016_UPTS_KP%c3%96',
              },
              Sonstige: {
                Schlagworte:
                  'Geldbuße; verspätete Übermittlung; Rechenschaftsbericht; verspätete Spendenmeldung; verspätete Weiterleitung; unzulässige Spende; Geldspende; Verlassenschaft; erstmaliger Verstoß',
                Upts: {
                  Partei: 'KPÖ (Kommunistische Partei Österreichs)',
                  GZ: '2026-0.495.016/UPTS/KPÖ',
                  Norm: 'PartG §2 Z1\r\nPartG §2 Z5\r\nPartG §2 Z5b\r\nPartG §5 Abs1\r\nPartG §5 Abs4a Z3\r\nPartG §5 Abs7\r\nPartG §6 Abs2\r\nPartG §6 Abs5\r\nPartG §6 Abs7\r\nPartG §11 Abs1\r\nPartG §11 Abs8\r\nPartG §12 Abs1\r\nPartG §12 Abs3\r\nPartG §12 Abs5',
                  Entscheidungsdatum: '2026-11-03',
                },
              },
            },
            Dokumentliste: {
              ContentReference: {
                ContentType: 'MainDocument',
                Name: 'Hauptdokument',
                Urls: {
                  ContentUrl: {
                    DataType: 'Pdf',
                    Url: 'https://ogd.ris.bka.gv.at/Dokumente/Upts/UPTS_20261103_2026_0_495_016_UPTS_KPÖ/UPTS_20261103_2026_0_495_016_UPTS_KPÖ.pdf',
                  },
                },
              },
            },
          },
        },
      ],
    },
  },
};

const LIVE_HISTORY_BGBLAUTH = {
  OgdSearchResult: {
    OgdDocumentResults: {
      Hits: { '@pageNumber': '1', '@pageSize': '10', '#text': '2' },
      OgdDocumentReference: [
        {
          Data: {
            Metadaten: {
              Technisch: {
                ID: 'BGBLA_2026_II_360',
                Applikation: 'BgblAuth',
                Organ:
                  'BMASGPK (Bundesministerium für Arbeit, Soziales, Gesundheit, Pflege und Konsumentenschutz)',
                Einbringer:
                  'BMASGPK (Bundesministerium für Arbeit, Soziales, Gesundheit, Pflege und Konsumentenschutz)',
                ImportTimestamp: '2026-12-04T16:33:47',
              },
              Allgemein: {
                DokumentUrl: 'https://ogd.ris.bka.gv.at/eli/bgbl/II/2026/360/20261204',
              },
              Bundesrecht: {
                Kurztitel:
                  'Feststellung der Ausgleichstaxe nach dem Behinderteneinstellungsgesetz für das Kalenderjahr 2027',
                Titel:
                  'Verordnung der Bundesministerin für Arbeit, Soziales, Gesundheit, Pflege und Konsumentenschutz über die Feststellung der Ausgleichstaxe nach dem Behinderteneinstellungsgesetz für das Kalenderjahr 2027',
                Eli: 'https://www.ris.bka.gv.at/eli/bgbl/II/2026/360/20261204',
                BgblAuth: {
                  Bgblnummer: 'BGBl. II Nr. 360/2026',
                  Teil: 'Teil2',
                  Ausgabedatum: '2026-12-04',
                  Typ: 'Verordnung',
                  AlteDokumentnummer: 'BGBLA_2026_II_360',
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
                      Url: 'https://ogd.ris.bka.gv.at/Dokumente/BgblAuth/BGBLA_2026_II_360/BGBLA_2026_II_360.xml',
                    },
                    {
                      DataType: 'Html',
                      Url: 'https://ogd.ris.bka.gv.at/Dokumente/BgblAuth/BGBLA_2026_II_360/BGBLA_2026_II_360.html',
                    },
                    {
                      DataType: 'Rtf',
                      Url: 'https://ogd.ris.bka.gv.at/Dokumente/BgblAuth/BGBLA_2026_II_360/BGBLA_2026_II_360.rtf',
                    },
                    {
                      DataType: 'Authentisch',
                      Url: 'https://ogd.ris.bka.gv.at/Dokumente/BgblAuth/BGBLA_2026_II_360/BGBLA_2026_II_360.pdf',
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
                ID: 'BGBLA_2026_II_359',
                Applikation: 'BgblAuth',
                Organ: 'BMF (Bundesministerium für Finanzen)',
                Einbringer: 'BMF (Bundesministerium für Finanzen)',
                ImportTimestamp: '2026-12-04T15:26:09',
              },
              Allgemein: {
                DokumentUrl: 'https://ogd.ris.bka.gv.at/eli/bgbl/II/2026/359/20261204',
              },
              Bundesrecht: {
                Kurztitel:
                  'Änderung der Verordnung über das Versehen der Genehmigungsdaten oder Typendaten bestimmter Fahrzeuge oder Fahrzeugkategorien mit einer Zulassungssperre in der Genehmigungsdatenbank',
                Titel:
                  'Verordnung des Bundesministers für Finanzen, mit der die Verordnung über das Versehen der Genehmigungsdaten oder Typendaten bestimmter Fahrzeuge oder Fahrzeugkategorien mit einer Zulassungssperre in der Genehmigungsdatenbank geändert wird',
                Eli: 'https://www.ris.bka.gv.at/eli/bgbl/II/2026/359/20261204',
                BgblAuth: {
                  Bgblnummer: 'BGBl. II Nr. 359/2026',
                  Teil: 'Teil2',
                  Ausgabedatum: '2026-12-04',
                  Typ: 'Verordnung',
                  AlteDokumentnummer: 'BGBLA_2026_II_359',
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
                      Url: 'https://ogd.ris.bka.gv.at/Dokumente/BgblAuth/BGBLA_2026_II_359/BGBLA_2026_II_359.xml',
                    },
                    {
                      DataType: 'Html',
                      Url: 'https://ogd.ris.bka.gv.at/Dokumente/BgblAuth/BGBLA_2026_II_359/BGBLA_2026_II_359.html',
                    },
                    {
                      DataType: 'Rtf',
                      Url: 'https://ogd.ris.bka.gv.at/Dokumente/BgblAuth/BGBLA_2026_II_359/BGBLA_2026_II_359.rtf',
                    },
                    {
                      DataType: 'Authentisch',
                      Url: 'https://ogd.ris.bka.gv.at/Dokumente/BgblAuth/BGBLA_2026_II_359/BGBLA_2026_II_359.pdf',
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

function singleHistoryEnvelope(ref: unknown): unknown {
  return {
    OgdSearchResult: {
      OgdDocumentResults: {
        Hits: { '@pageNumber': '1', '@pageSize': '10', '#text': '1' },
        OgdDocumentReference: ref,
      },
    },
  };
}

const LIVE_SONSTIGE_REFS = {
  Avn: {
    Data: {
      Metadaten: {
        Technisch: {
          ID: 'AVN_20261201_AVN_2026_28',
          Applikation: 'Avn',
          Organ:
            'BMSGPK (Bundesministerium für Soziales, Gesundheit, Pflege und Konsumentenschutz)',
          ImportTimestamp: '2026-12-01T10:12:06',
        },
        Allgemein: {
          DokumentUrl:
            'https://ogd.ris.bka.gv.at/Dokument.wxe?Abfrage=Avn&Dokumentnummer=AVN_20261201_AVN_2026_28',
        },
        Sonstige: {
          Kurztitel: 'Kundmachung über die Festlegung eines vektorfreien Zeitraumes',
          Titel: 'Kundmachung über die Festlegung eines vektorfreien Zeitraumes',
          Kundmachungsdatum: '2026-12-01',
          Schlagworte: 'BTV, Blauzungenkrankheit, Vektorfrei, Gnitzen',
          Avn: {
            Avnnummer: 'AVN 2026/28',
            Typ: 'Kundmachung',
            Inkrafttretensdatum: '2026-12-01',
            Geschaeftszahl: '2026-1.007.801',
            Normen: {
              item: 'Blauzungenkrankheit-Bekämpfungsverordnung (BZK-BV), BGBl. II Nr. 248/2024, in Verbindung mit Anhang IX Teil 2 der delegierten Verordnung (EU) 2020/688',
            },
            Kurzinformation: 'Kundmachung über die Festlegung eines vektorfreien Zeitraumes',
          },
        },
      },
      Dokumentliste: {
        ContentReference: {
          ContentType: 'MainDocument',
          Name: 'Hauptdokument',
          Urls: {
            ContentUrl: {
              DataType: 'Authentisch',
              Url: 'https://ogd.ris.bka.gv.at/Dokumente/Avn/AVN_20261201_AVN_2026_28/AVN_20261201_AVN_2026_28.pdf',
            },
          },
        },
      },
    },
  },
  Avsv: {
    Data: {
      Metadaten: {
        Technisch: {
          ID: 'AVSV_2026_0074',
          Applikation: 'Avsv',
          Organ: 'DVSV Gesamtvertrag',
          ImportTimestamp: '2026-11-26T15:48:53',
        },
        Allgemein: {
          DokumentUrl:
            'https://ogd.ris.bka.gv.at/Dokument.wxe?Abfrage=Avsv&Dokumentnummer=AVSV_2026_0074',
        },
        Sonstige: {
          Kurztitel: 'Änderung zum Eltern-Kind-Pass-Ärzte-Gesamtvertrag',
          Titel: 'Änderung zum Eltern-Kind-Pass-Ärzte-Gesamtvertrag',
          Kundmachungsdatum: '2026-11-26',
          Avsv: {
            Urheber: 'DVSV Gesamtvertrag',
            Avsvnummer: 'avsv Nr. 74/2026',
            Dokumentart: 'DVSV Eltern-Kind-Pass-Ärzte-Gesamtvertrag',
            Beschluesse: { Organ: 'Vertragspartner', Datum: '2026-11-09', GZ: '' },
            Kurzinformation: 'Änderung zum Eltern-Kind-Pass-Ärzte-Gesamtvertrag',
          },
        },
      },
      Dokumentliste: {
        ContentReference: {
          ContentType: 'MainDocument',
          Name: 'Hauptdokument',
          Urls: {
            ContentUrl: {
              DataType: 'Authentisch',
              Url: 'https://ogd.ris.bka.gv.at/Dokumente/Avsv/AVSV_2026_0074/AVSV_2026_0074.pdf',
            },
          },
        },
      },
    },
  },
  Erlaesse: {
    Data: {
      Metadaten: {
        Technisch: {
          ID: 'ERL_BMJ_20261124_2026_0_833_525',
          Applikation: 'Erlaesse',
          Organ: 'Bundesministerium für Justiz',
          Einbringer: 'Bundesministerium für Justiz',
          ImportTimestamp: '2026-12-01T14:11:13',
        },
        Allgemein: {
          Geaendert: '2026-12-01',
          DokumentUrl:
            'https://ogd.ris.bka.gv.at/Dokument.wxe?Abfrage=Erlaesse&Dokumentnummer=ERL_BMJ_20261124_2026_0_833_525',
        },
        Sonstige: {
          Kurztitel: 'Richtlinien zur Strafverfolgung bei Delikten im sozialen Nahraum, 4. Auflage',
          Titel: 'Richtlinien zur Strafverfolgung bei Delikten im sozialen Nahraum, 4. Auflage',
          Erlaesse: {
            Bundesministerium: 'Bundesministerium für Justiz',
            Genehmigungsdatum: '2026-11-24',
            Inkrafttretensdatum: '2026-12-01',
            Abteilung: 'V 3',
            Typ: 'Erlass',
            Geschaeftszahl: { item: '2026-0.833.525' },
            Fundstelle: 'eJABl Nr. 20/2026',
            Normen: { item: '§§ 4, 8 DV-StAG' },
            Kurzinformation:
              'Richtlinien zur Strafverfolgung bei Delikten im sozialen Nahraum, 4. Auflage',
          },
        },
      },
      Dokumentliste: {
        ContentReference: {
          ContentType: 'MainDocument',
          Name: 'Hauptdokument',
          Urls: {
            ContentUrl: {
              DataType: 'Pdf',
              Url: 'https://ogd.ris.bka.gv.at/Dokumente/Erlaesse/ERL_BMJ_20261124_2026_0_833_525/ERL_BMJ_20261124_2026_0_833_525.pdf',
            },
          },
        },
      },
    },
  },
  KmGer: {
    Data: {
      Metadaten: {
        Technisch: {
          ID: 'KMGER_LVWGVO_20260930_LVwG_0201',
          Applikation: 'KmGer',
          Organ: 'LVwG Vorarlberg',
          ImportTimestamp: '2026-09-30T08:52:48',
        },
        Allgemein: {
          DokumentUrl:
            'https://ogd.ris.bka.gv.at/Dokument.wxe?Abfrage=KmGer&Dokumentnummer=KMGER_LVWGVO_20260930_LVwG_0201',
        },
        Sonstige: {
          Kurztitel: 'GV 2026',
          Titel: 'Geschäftsverteilung 2026',
          Kundmachungsdatum: '2026-09-30',
          KmGer: {
            Gericht: 'LVwG Vorarlberg',
            GZ: 'LVwG-0201',
            Typ: 'Geschaeftsverteilung',
            Kurzinformation: 'Geschäftsverteilung 2026',
            Inkrafttretensdatum: '2026-10-01',
          },
        },
      },
      Dokumentliste: {
        ContentReference: {
          ContentType: 'MainDocument',
          Name: 'Hauptdokument',
          Urls: {
            ContentUrl: {
              DataType: 'Authentisch',
              Url: 'https://ogd.ris.bka.gv.at/Dokumente/KmGer/KMGER_LVWGVO_20260930_LVwG_0201/KMGER_LVWGVO_20260930_LVwG_0201.pdf',
            },
          },
        },
      },
    },
  },
  Mrp: {
    Data: {
      Metadaten: {
        Technisch: {
          ID: 'MRP_20261127_72a',
          Applikation: 'Mrp',
          Organ: 'BKA (Bundeskanzleramt)',
          Einbringer: 'BMB (Bundesministerium für Bildung)',
          ImportTimestamp: '2026-11-30T09:05:29',
        },
        Allgemein: {
          DokumentUrl:
            'https://ogd.ris.bka.gv.at/Dokument.wxe?Abfrage=Mrp&Dokumentnummer=MRP_20261127_72a',
        },
        Sonstige: {
          Mrp: {
            Einbringer: { item: 'BMB (Bundesministerium für Bildung)' },
            Sitzungsdatum: '2026-11-27',
            Sitzungsnummer: '72a',
            Gesetzgebungsperiode: 'XXVIII',
          },
        },
      },
      Dokumentliste: {
        ContentReference: {
          ContentType: 'MainDocument',
          Name: 'Hauptdokument',
          Urls: {
            ContentUrl: {
              DataType: 'Pdf',
              Url: 'https://ogd.ris.bka.gv.at/Dokumente/Mrp/MRP_20261127_72a/MRP_20261127_72a.pdf',
            },
          },
        },
      },
    },
  },
  PruefGewO: {
    Data: {
      Metadaten: {
        Technisch: {
          ID: 'PRUEF_20261119_2026_0_794_659',
          Applikation: 'PruefGewO',
          Organ: 'BMDW (Bundesministerium für Digitalisierung und Wirtschaftsstandort)',
          ImportTimestamp: '2026-11-23T09:39:45',
        },
        Allgemein: {
          DokumentUrl:
            'https://ogd.ris.bka.gv.at/Dokument.wxe?Abfrage=PruefGewO&Dokumentnummer=PRUEF_20261119_2026_0_794_659',
        },
        Sonstige: {
          Kurztitel: 'Hufschmied:in vertieft – Validierungs- und Prüfungsverordnung',
          Titel:
            'Verordnung der Bundesinnung der Metalltechniker über die Einführung und den Erwerb\r\ndes Fachdiploms Hufschmied:in vertieft – zur nachhaltigen Gesundheit von Huf- und\r\nKlauentieren',
          Kundmachungsdatum: '2026-11-19',
          Schlagworte:
            'Hufschmied, Huf, Klauenbeschlag, Hufeisen, Tierwohl, Huf- und Klauenversorgung',
          PruefGewO: {
            Typ: 'Fachdiplom',
            Kurzinformation: 'Hufschmied:in vertieft – Validierungs- und Prüfungsverordnung',
            Inkrafttretensdatum: '2027-01-01',
            GZ: '2026-0.794.659',
          },
        },
      },
      Dokumentliste: {
        ContentReference: {
          ContentType: 'MainDocument',
          Name: 'Hauptdokument',
          Urls: {
            ContentUrl: {
              DataType: 'Authentisch',
              Url: 'https://ogd.ris.bka.gv.at/Dokumente/PruefGewO/PRUEF_20261119_2026_0_794_659/PRUEF_20261119_2026_0_794_659.pdf',
            },
          },
        },
      },
    },
  },
  Spg: {
    Data: {
      Metadaten: {
        Technisch: {
          ID: 'SPG_AT_OSG_V_20261031_9_2026',
          Applikation: 'Spg',
          Organ: 'BMSGPK Oesterreich',
          ImportTimestamp: '2026-10-30T15:25:38',
        },
        Allgemein: {
          DokumentUrl:
            'https://ogd.ris.bka.gv.at/Dokument.wxe?Abfrage=Spg&Dokumentnummer=SPG_AT_OSG_V_20261031_9_2026',
        },
        Sonstige: {
          Kurztitel:
            'Verordnung der Gesundheitsplanungs GmbH zur Verbindlichmachung von Teilen des Österreichischen Strukturplans Gesundheit (ÖSG VO 2026)',
          Titel:
            'Verordnung der Gesundheitsplanungs GmbH zur Verbindlichmachung von Teilen des Österreichischen Strukturplans Gesundheit (ÖSG VO 2026)',
          Kundmachungsdatum: '2026-10-30',
          Schlagworte: 'Überregionale Versorgungsplanung, Expertisezentren, Großgeräte\r\n',
          Spg: {
            Spgnummer: '9/2026',
            Typ: 'OsgVerordnung',
            Land: 'Oesterreich',
            Kurzinformation:
              'Verordnung der Gesundheitsplanungs GmbH zur Verbindlichmachung von Teilen des Österreichischen Strukturplans Gesundheit (ÖSG VO 2026)',
            Inkrafttretensdatum: '2026-10-31',
          },
        },
      },
      Dokumentliste: {
        ContentReference: {
          ContentType: 'MainDocument',
          Name: 'Hauptdokument',
          Urls: {
            ContentUrl: {
              DataType: 'Authentisch',
              Url: 'https://ogd.ris.bka.gv.at/Dokumente/Spg/SPG_AT_OSG_V_20261031_9_2026/SPG_AT_OSG_V_20261031_9_2026.pdf',
            },
          },
        },
      },
    },
  },
} as const;

async function callHistoryWire(payload: unknown, input: Record<string, unknown>) {
  trackChanges.mockResolvedValue(parseHistoryResponse(payload));
  const result = await runToolContract(risTrackChanges, input as never);
  expect(result.isError).not.toBe(true);
  const { results } = risTrackChanges.output.parse(result.structuredContent);
  const text = contentText(result);
  const blockFor = (documentNumber: string) =>
    text.split('\n\n').find((block) => block.includes(`**Document:** ${documentNumber}`)) ?? '';
  return { blockFor, byId: new Map(results.map((r) => [r.document_number, r])), result, results };
}

describe('risTrackChanges — Sonstige case_numbers and decision_date (#124)', () => {
  it('populates case_numbers and decision_date on Upts rows on both surfaces', async () => {
    const { blockFor, byId } = await callHistoryWire(LIVE_HISTORY_UPTS, {
      application: 'Upts',
      changed_from: '2026-11-12',
      changed_to: '2026-11-12',
    });
    expect(byId.get('UPTS_20261103_2026_0_647_799_UPTS_MFG')).toMatchObject({
      binding_status: 'decision',
      case_numbers: ['2026-0.647.799/UPTS/MFG'],
      decision_date: '2026-11-03',
      deleted: false,
      imported: '2026-11-12T13:56:14',
    });
    expect(byId.get('UPTS_20261103_2026_0_495_016_UPTS_KPÖ')).toMatchObject({
      case_numbers: ['2026-0.495.016/UPTS/KPÖ'],
      decision_date: '2026-11-03',
      imported: '2026-11-12T13:44:54',
    });
    const mfg = blockFor('UPTS_20261103_2026_0_647_799_UPTS_MFG');
    expect(mfg).toContain('## 2026-0.647.799/UPTS/MFG\n');
    expect(mfg).toContain('**Decided:** 2026-11-03');
    expect(mfg).toContain('**Imported:** 2026-11-12T13:56:14');
    const kpo = blockFor('UPTS_20261103_2026_0_495_016_UPTS_KPÖ');
    expect(kpo).toContain('## 2026-0.495.016/UPTS/KPÖ\n');
    expect(kpo).toContain('**Decided:** 2026-11-03');
    expect(kpo).toContain('**Imported:** 2026-11-12T13:44:54');
    expect(kpo).toContain(
      '[PDF](<https://ogd.ris.bka.gv.at/Dokumente/Upts/UPTS_20261103_2026_0_495_016_UPTS_KPÖ/UPTS_20261103_2026_0_495_016_UPTS_KPÖ.pdf>)',
    );
    // CommonMark percent-encodes the non-ASCII Ö in KPÖ's PDF href, so verify strict readback on MFG.
    const mfgOnly = await callHistoryWire(
      singleHistoryEnvelope(
        LIVE_HISTORY_UPTS.OgdSearchResult.OgdDocumentResults.OgdDocumentReference[0],
      ),
      { application: 'Upts', changed_from: '2026-11-12', changed_to: '2026-11-12' },
    );
    expectReadBack(mfgOnly.result, mfgOnly.results);
  });

  it.each([
    ['Erlaesse', 'ERL_BMJ_20261124_2026_0_833_525', ['2026-0.833.525']],
    ['Avn', 'AVN_20261201_AVN_2026_28', ['2026-1.007.801']],
    ['KmGer', 'KMGER_LVWGVO_20260930_LVwG_0201', ['LVwG-0201']],
    ['PruefGewO', 'PRUEF_20261119_2026_0_794_659', ['2026-0.794.659']],
  ] as const)(
    'surfaces case_numbers (and no decision_date) on %s rows',
    async (application, documentNumber, expectedCases) => {
      const { blockFor, byId, result, results } = await callHistoryWire(
        singleHistoryEnvelope(LIVE_SONSTIGE_REFS[application]),
        { application },
      );
      const row = byId.get(documentNumber)!;
      expect(row.case_numbers).toEqual(expectedCases);
      expect(row).not.toHaveProperty('decision_date');
      const block = blockFor(documentNumber);
      expect(block).toContain(`## ${expectedCases[0]}\n**Title:** `);
      expect(block).not.toContain('**Decided:**');
      expectReadBack(result, results);
    },
  );

  it.each([
    ['Mrp', 'MRP_20261127_72a'],
    ['Avsv', 'AVSV_2026_0074'],
    ['Spg', 'SPG_AT_OSG_V_20261031_9_2026'],
  ] as const)(
    'keeps %s rows without case_numbers or decision_date',
    async (application, documentNumber) => {
      const { blockFor, byId, result, results } = await callHistoryWire(
        singleHistoryEnvelope(LIVE_SONSTIGE_REFS[application]),
        { application },
      );
      const row = byId.get(documentNumber)!;
      expect(row).not.toHaveProperty('case_numbers');
      expect(row).not.toHaveProperty('decision_date');
      expect(blockFor(documentNumber)).toContain(`## ${documentNumber}\n`);
      expectReadBack(result, results);
    },
  );

  it('describes case_numbers, decision_date, and tool coverage accurately', () => {
    const { shape } = risTrackChanges.output.shape.results.element;
    expect(shape.case_numbers.description).not.toContain('which carry no title');
    expect(shape.case_numbers.description).toContain('Upts');
    expect(shape.case_numbers.description).toContain('Erlaesse');
    expect(shape.decision_date.description).toContain('Upts');
    expect(shape.decision_date.description).toContain('Judikatur');
    expect(risTrackChanges.description).toContain('Upts');
    expect(risTrackChanges.description).toContain('Sonstige');
  });
});

describe('risTrackChanges — History import timestamp (#128)', () => {
  it('surfaces imported verbatim without changed or "**Changed:** unknown" on BgblAuth and Upts', async () => {
    const bgbl = await callHistoryWire(LIVE_HISTORY_BGBLAUTH, {
      application: 'BgblAuth',
      changed_from: '2026-12-04',
      changed_to: '2026-12-04',
    });
    const row = bgbl.byId.get('BGBLA_2026_II_360')!;
    expect(row.imported).toBe('2026-12-04T16:33:47');
    expect(row).not.toHaveProperty('changed');
    expect(row).not.toHaveProperty('published');
    const bgblBlock = bgbl.blockFor('BGBLA_2026_II_360');
    expect(bgblBlock).toContain('**Imported:** 2026-12-04T16:33:47');
    expect(bgblBlock).not.toContain('**Changed:**');
    expect(bgblBlock).not.toContain('unknown');
    expectReadBack(bgbl.result, bgbl.results);

    const upts = await callHistoryWire(LIVE_HISTORY_UPTS, {
      application: 'Upts',
      changed_from: '2026-11-12',
      changed_to: '2026-11-12',
    });
    const uptsRow = upts.byId.get('UPTS_20261103_2026_0_647_799_UPTS_MFG')!;
    expect(uptsRow.imported).toBe('2026-11-12T13:56:14');
    expect(uptsRow).not.toHaveProperty('changed');
    expect(upts.blockFor('UPTS_20261103_2026_0_647_799_UPTS_MFG')).not.toContain('**Changed:**');
  });

  it('joins Changed, Imported, and Published only for present fields and never emits "**Changed:** unknown"', () => {
    const base = {
      binding_status: 'authentic',
      content_urls: {},
      deleted: false,
      document_number: 'DOC_1',
    } as const;
    const render = (extra: Record<string, string>) =>
      (risTrackChanges.format!({ results: [{ ...base, ...extra }] })[0] as { text: string }).text;

    expect(render({ imported: '2026-12-04T16:33:47' })).toContain(
      '\n**Imported:** 2026-12-04T16:33:47\n',
    );
    expect(render({ imported: '2026-12-04T16:33:47' })).not.toContain('**Changed:**');
    expect(render({ published: '2024-07-23' })).toContain('\n**Published:** 2024-07-23\n');
    expect(render({ published: '2024-07-23' })).not.toContain('**Changed:**');
    expect(render({ imported: '2026-12-04T16:33:47', published: '2024-07-23' })).toContain(
      '\n**Imported:** 2026-12-04T16:33:47 | **Published:** 2024-07-23\n',
    );
    expect(
      render({
        changed: '2026-10-16',
        imported: '2026-10-16T16:15:34',
        published: '2024-07-23',
      }),
    ).toContain(
      '\n**Changed:** 2026-10-16 | **Imported:** 2026-10-16T16:15:34 | **Published:** 2024-07-23\n',
    );
    expect(render({ changed: '2026-12-01', imported: '2026-12-01T14:11:13' })).toContain(
      '\n**Changed:** 2026-12-01 | **Imported:** 2026-12-01T14:11:13\n',
    );
    const bare = render({});
    expect(bare).not.toContain('**Changed:**');
    expect(bare).not.toContain('**Imported:**');
    expect(bare).not.toContain('**Published:**');
  });

  it('returns an empty page with guidance when History matches no imports in the window', async () => {
    const { result, results } = await callHistoryWire(fixture('search-zero-hits.json'), {
      application: 'Upts',
      changed_from: '2026-11-03',
      changed_to: '2026-11-03',
    });
    expect(results).toEqual([]);
    const text = contentText(result);
    expect(text).toContain('_No changes on this page._');
    expect(text).toContain('0 changes in Upts between 2026-11-03 and 2026-11-03.');
  });

  it('documents imported and no longer promises changed on every row', () => {
    const { shape } = risTrackChanges.output.shape.results.element;
    expect(shape.imported.description).toContain('ImportTimestamp');
    expect(shape.changed.description).toContain('when RIS records it');
    expect(risTrackChanges.description).toContain('imported');
    expect(risTrackChanges.description).not.toContain('plus its last-changed date');
  });

  it('rejects an invalid application code before hitting RIS', async () => {
    const result = await runToolContract(risTrackChanges, { application: 'NotARealApp' } as never);
    expectArgumentRejection(result, ['application']);
    expect(trackChanges).not.toHaveBeenCalled();
  });
});
