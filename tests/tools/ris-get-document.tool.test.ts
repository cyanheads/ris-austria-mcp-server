/**
 * @fileoverview Tests for the ris_get_document tool — local addressing/URL-allowlist guards
 * (rejected before any network call), format handling (markdown/html/xml/urls_only) across
 * full, authentic_pdf_only, pdf_only, and metadata-only applications, screen-reader-twin
 * stripping at the markdown boundary, overflow-to-outline and selective section retrieval
 * (including unmatched-selector disclosure), PDF text extraction and its degradations,
 * image-only renditions, error-contract mapping, and format() parity. The RIS service module is
 * mocked so the suite is fully offline: `buildDocumentContentUrl` delegates to a real
 * `RisService` instance (pure URL construction — no network), `fetchDocumentContent` and
 * `fetchDocumentBytes` are `vi.fn()`s resolving canned content — for the rendering cases, real
 * RIS markup and PDFs captured under `tests/fixtures/ris/`.
 * @module tests/tools/ris-get-document.tool.test
 */

import { readFileSync } from 'node:fs';

import {
  configurationError,
  JsonRpcErrorCode,
  McpError,
  notFound,
  serviceUnavailable,
  timeout,
} from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { markdown, pdfParser } from '@cyanheads/mcp-ts-core/utils';
import MarkdownIt from 'markdown-it';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  addressableSections,
  layoutLabelledItem,
  OUTLINE_BUDGET_BYTES,
  outlineDocument,
  parseDocumentUrl,
  quotedHeadings,
  resolveOrdinalEscapes,
  risGetDocument,
  segmentDocument,
  selectDocumentSections,
  toMarkdown,
  windowDocument,
} from '@/mcp-server/tools/definitions/ris-get-document.tool.js';
import { readDocumentLink } from '@/services/ris/document-link.js';
import { parseSearchResponse } from '@/services/ris/normalizer.js';
import { type RisContentFormat, RisService } from '@/services/ris/ris-service.js';

import {
  contentText,
  contractError,
  expectArgumentRejection,
  HOSTILE_TEXT,
  linkDestinations,
  readCommonMark,
  type ToolResult,
  type WireError,
} from './_wire.js';

const { buildDocumentContentUrl, fetchDocumentBytes, fetchDocumentContent } = vi.hoisted(() => ({
  buildDocumentContentUrl: vi.fn(),
  fetchDocumentBytes: vi.fn(),
  fetchDocumentContent: vi.fn(),
}));

vi.mock('@/services/ris/ris-service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/ris/ris-service.js')>();
  // buildDocumentContentUrl is pure (no network) — delegate to a real instance so
  // constructed URLs stay correct without duplicating the per-application segment map.
  const real = new actual.RisService('test-agent/0.0.0');
  buildDocumentContentUrl.mockImplementation(
    (application: string, documentNumber: string, format: RisContentFormat, contentName?: string) =>
      real.buildDocumentContentUrl(application, documentNumber, format, contentName),
  );
  return {
    ...actual,
    getRisService: () => ({ buildDocumentContentUrl, fetchDocumentBytes, fetchDocumentContent }),
  };
});

/** Await a handler call expected to reject, and narrow the rejection to an McpError. */
async function captureError(result: unknown | Promise<unknown>): Promise<McpError> {
  const err = await Promise.resolve(result).catch((e: unknown) => e);
  if (!(err instanceof McpError)) throw new Error('unreachable — expected an McpError');
  return err;
}

/**
 * HTML whose markdown conversion exceeds the outline budget (~720 KB), split into 15
 * `## Artikel N` sections each carrying a section-unique `xSECTIONxNx` token so a selective
 * re-call can be checked to return only the requested section's text.
 */
function oversizedArticlesHtml(): string {
  const body = (n: number) => `<p>${`xSECTIONx${n}x `.repeat(4000)}</p>`;
  return Array.from({ length: 15 }, (_, i) => `<h2>Artikel ${i + 1}</h2>${body(i + 1)}`).join('\n');
}

/**
 * HTML rendering to ~60 KB of markdown across 6 `## Artikel N` sections — a real government
 * bill's order of magnitude, and the band the budget moved through: over the current budget,
 * far under the 500,000 it used to be.
 */
function midSizedArticlesHtml(): string {
  const body = (n: number) => `<p>${`xSECTIONx${n}x `.repeat(1000)}</p>`;
  return Array.from({ length: 6 }, (_, i) => `<h2>Artikel ${i + 1}</h2>${body(i + 1)}`).join('\n');
}

/**
 * HTML rendering to heading-free markdown — a court decision's shape, the case the outline
 * could not reach. Every paragraph opens with its own ordinal token, so a window retrieval
 * can be checked to return one contiguous run and nothing from its neighbours. 400
 * paragraphs render to ~112 KB, 150 to ~42 KB (just over the budget).
 */
function headingFreeDecisionHtml(paragraphs: number): string {
  const body = 'Der Beschwerdeführer brachte vor. '.repeat(8);
  return Array.from({ length: paragraphs }, (_, i) => `<p>xPARAx${i}x ${body}</p>`).join('\n');
}

/**
 * `url` on the default content host. A `document_url`'s origin is dropped, so every rendition
 * URL the tool constructs or fetches lands there, whichever RIS origin the input carried (#75).
 */
function onContentHost(url: string): string {
  return url.replace(/^https:\/\/www\./u, 'https://ogd.');
}

/** Read a captured RIS rendition fixture as its raw body text. */
function fixture(name: string): string {
  return readFileSync(new URL(`../fixtures/ris/${name}`, import.meta.url), 'utf8');
}

/**
 * A real BrKons rendition excerpt carrying four `aria-hidden` / `sr-only` twin shapes.
 * Under the outline budget, no §/Artikel/Anlage headings.
 */
const SR_ONLY_HTML = fixture('document-brkons-sr-only.html');

/**
 * A real RegV rendition excerpt — three `Artikel N` sections, far under the outline budget.
 * The arm where an unmatched `sections` selector used to return the whole document silently.
 */
const ARTIKEL_SECTIONS_HTML = fixture('document-regv-artikel-sections.html');

/**
 * A real BrKons rendition excerpt (NOR40262455, DSG § 9): an Absatz list with an inserted
 * (1a), a nested Ziffer list with gaps in its numbering, a litera list, and a Schlussteil.
 */
const ABSATZ_LISTS_HTML = fixture('document-brkons-absatz-lists.html');

/**
 * A real BgblAuth rendition (BGBLA_2026_I_82): ordinals in running text, behind a heading and
 * a table-cell boundary, and amendment Absätze rendered as one-item lists.
 */
const ORDINALS_HTML = fixture('document-bgblauth-ordinals.html');

/**
 * Real amending acts (captured 2026-11-09, the stylesheet dropped — the markdown is unchanged)
 * whose replacement text quotes §/Artikel/Anlage headings inside „…“:
 * BGBLA_2012_I_51, the Verwaltungsgerichtsbarkeits-Novelle, quoting whole new B-VG articles and
 * an Anlage; BGBLA_2018_I_24, a DSG amendment whose only headings are quoted; and
 * LGBLA_WI_20261109_40, a Vienna amendment (Artikel I) followed by a new law of eleven §§
 * (Artikel II).
 */
const B_VG_NOVELLE_HTML = fixture('document-bgblauth-2012-i-51.html');
const DSG_NOVELLE_HTML = fixture('document-bgblauth-2018-i-24.html');
const WIEN_NOVELLE_HTML = fixture('document-lgblauth-wi-20261109-40.html');

/**
 * Real Erv translations (captured 2026-11-29, the stylesheet dropped — the markdown is
 * unchanged), which print every heading in German and then in English, the two languages
 * interleaved paragraph by paragraph: ERV_1962_235 whole; ERV_1979_140 from § 28 to § 30, where
 * RIS indents the German § 29 heading one space; and ERV_1999_1_165 from its table of contents,
 * whose Artikel 1 and Artikel 2 lines are headings too, to the § 4 under the body's Artikel 2.
 * Each excerpt keeps the table's title row, whose unclosed `<div>` decides how the rows after it
 * parse, and every passage in it matches the live rendition's byte for byte.
 */
const ERV_1962_235_HTML = fixture('document-erv-1962-235.html');
const ERV_INDENTED_HTML = fixture('document-erv-1979-140-indented.html');
const ERV_ARTICLES_HTML = fixture('document-erv-1999-1-165-articles.html');

/**
 * The Erläuterungen of BEGUT_F2F0AF89_6E87_449F_A706_0D66F9C28E4A (captured 2026-11-29, the
 * stylesheet dropped and line endings LF — the markdown is unchanged): 103,755 bytes of notes
 * under 28 headings of their own (`Kompetenzgrundlage:`, `Zu Z 10 (§ 14 Abs. 3 EU-JZG)`), none
 * of them a §/Artikel/Anlage heading.
 */
const ERL_HTML = fixture('document-begut-f2f0af89-erl.html');

/**
 * Serve `text` for every rendition fetch, reporting the URL it was asked for as the URL fetched —
 * as the service does, whose `url` is always the rendition's URL on the content host.
 */
function serveRendition(text: string): void {
  fetchDocumentContent.mockImplementation((url: string) =>
    Promise.resolve({ text, byteSize: text.length, url }),
  );
}

/** Resolve the tool against canned rendition text. */
async function callTool(html: string, input: Record<string, unknown>) {
  serveRendition(html);
  const ctx = createMockContext({ errors: risGetDocument.errors });
  const parsed = risGetDocument.input.parse({
    document_number: 'NOR40262691',
    application: 'BrKons',
    ...input,
  });
  return { ctx, result: await risGetDocument.handler(parsed, ctx) };
}

beforeEach(() => {
  buildDocumentContentUrl.mockClear();
  fetchDocumentBytes.mockReset();
  fetchDocumentContent.mockReset();
});

describe('risGetDocument — addressing guards (no fetch)', () => {
  it('honors a folded explicit application even when the number suggests another', async () => {
    const result = await runToolContract(risGetDocument, {
      application: 'justiz' as never,
      document_number: 'NOR40248354',
      format: 'urls_only',
    });
    expect(result.structuredContent).toMatchObject({
      application: 'Justiz',
      document_number: 'NOR40248354',
      content_urls: {
        html: 'https://ogd.ris.bka.gv.at/Dokumente/Justiz/NOR40248354/NOR40248354.html',
      },
    });
    expect(contentText(result)).toContain('/Justiz/NOR40248354/');
    expect(fetchDocumentContent).not.toHaveBeenCalled();
    expect(fetchDocumentBytes).not.toHaveBeenCalled();
  });

  it('rejects a number beside a URL even without application', async () => {
    const error = await contractError(risGetDocument, {
      document_number: 'NOR40248354',
      document_url: 'https://ris.bka.gv.at/eli/bgbl/i/1999/165/A2P4/NOR40212006',
    });
    expect(error.data?.reason).toBe('invalid_addressing');
    expect(error.message).toContain('not both addressing modes');
    expect(fetchDocumentContent).not.toHaveBeenCalled();
  });

  it('rejects when neither addressing mode is provided', async () => {
    const ctx = createMockContext({ errors: risGetDocument.errors });
    const input = risGetDocument.input.parse({});
    const err = await captureError(risGetDocument.handler(input, ctx));
    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.data).toMatchObject({ reason: 'invalid_addressing' });
    expect(err.message).toContain('document_number together with application');
    expect(fetchDocumentContent).not.toHaveBeenCalled();
  });

  it('rejects when both addressing modes are provided', async () => {
    const ctx = createMockContext({ errors: risGetDocument.errors });
    const input = risGetDocument.input.parse({
      document_number: 'NOR40262691',
      application: 'BrKons',
      document_url: 'https://www.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40262691/NOR40262691.html',
    });
    const err = await captureError(risGetDocument.handler(input, ctx));
    expect(err.data).toMatchObject({ reason: 'invalid_addressing' });
    expect(err.message).toContain('not both addressing modes');
    expect(fetchDocumentContent).not.toHaveBeenCalled();
  });

  it.each([
    ['BrKons', 'NOR40262691'],
    ['LrKons', 'LWI40008737'],
    ['Normenliste', 'NL00015286'],
    ['BgblPdf', '2003_118_1'],
    ['BgblAlt', 'rgb1848_0001_00001'],
    ['BgblAlt', 'bgb1930_0378_01869'],
    ['BgblAlt', 'sgb1918_0106_00155_a'],
    ['Pvak', 'A19_PVAK_99_03_01'],
    ['Dsk', 'PDKT_20261007_2026_0_518_969__00'],
    ['Begut', 'BEGUT_COO_2026_100_2_364137'],
    ['KmGer', 'KMGER_LVWGTI_20260807_LVwG_102_123_2026'],
    ['Lvwg', 'LVWGT_TI_20251009_LVwG_2025_47_1725_8_00'],
  ] as const)(
    'returns the same urls_only result for %s and bare %s',
    async (application, document_number) => {
      const input = { document_number, format: 'urls_only' } as const;
      const bare = await runToolContract(risGetDocument, input);
      const pair = await runToolContract(risGetDocument, { ...input, application });
      expect(bare.structuredContent).toMatchObject({ application, document_number });
      expect(bare.structuredContent).toEqual(pair.structuredContent);
      expect(bare.content).toEqual(pair.content);
      const text = readCommonMark(contentText(bare));
      expect(text).toContain(application);
      expect(text).toContain(document_number);
      expect(fetchDocumentContent).not.toHaveBeenCalled();
      expect(fetchDocumentBytes).not.toHaveBeenCalled();
    },
  );

  it.each(['bgb1930_0378_01869', 'sgb1918_0106_00155_a'])(
    'returns the same markdown result for explicit BgblAlt and bare %s',
    async (document_number) => {
      const input = { document_number, format: 'markdown' } as const;
      const bare = await runToolContract(risGetDocument, input);
      const pair = await runToolContract(risGetDocument, { ...input, application: 'BgblAlt' });
      expect(bare.isError).not.toBe(true);
      expect(bare.structuredContent).toMatchObject({ application: 'BgblAlt', document_number });
      expect(bare.structuredContent).toEqual(pair.structuredContent);
      expect(bare.content).toEqual(pair.content);
      expect(fetchDocumentContent).not.toHaveBeenCalled();
      expect(fetchDocumentBytes).not.toHaveBeenCalled();
    },
  );

  it.each([
    'NORbogus',
    'JJR_',
    '..',
    'RS0022961',
    'JJT_1/2',
    'rgb1848_0001_00001/',
    'BGB1930_0378_01869',
    'bgb1930_0378_0186',
    'bgb1930_0378_01869_extra',
    'sgb1918_0106_00155_A',
  ])('asks for the application locally for %s', async (document_number) => {
    const result = await runToolContract(risGetDocument, { document_number });
    expect(result.isError).toBe(true);
    const hint = expect.stringContaining('application');
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'invalid_addressing', recovery: { hint } },
      },
    });
    expect(contentText(result)).toContain('invalid_addressing');
    expect(contentText(result)).toContain('application');
    expect(buildDocumentContentUrl).not.toHaveBeenCalled();
    expect(fetchDocumentBytes).not.toHaveBeenCalled();
    expect(fetchDocumentContent).not.toHaveBeenCalled();
  });

  it('routes a bare decision to the ordinary rendition fetch and propagates a miss', async () => {
    const document_number = 'JJT_20140709_OGH0002_0020OB00067_14P0000_000';
    serveRendition('<p>Entscheidung</p>');
    const result = await runToolContract(risGetDocument, { document_number });
    expect(result.structuredContent).toMatchObject({
      application: 'Justiz',
      document_number,
      text: 'Entscheidung',
    });
    expect(contentText(result)).toContain('Entscheidung');
    expect(fetchDocumentContent).toHaveBeenCalledOnce();
    fetchDocumentContent.mockRejectedValueOnce(notFound('Missing document'));
    const missing = await contractError(risGetDocument, { document_number: 'NOR99999999' });
    expect(missing.data?.reason).toBe('document_not_found');
    expect(fetchDocumentContent).toHaveBeenCalledTimes(2);
  });

  it('rejects application without document_number', async () => {
    const ctx = createMockContext({ errors: risGetDocument.errors });
    const input = risGetDocument.input.parse({ application: 'BrKons' });
    const err = await captureError(risGetDocument.handler(input, ctx));
    expect(err.data).toMatchObject({ reason: 'invalid_addressing' });
    expect(fetchDocumentContent).not.toHaveBeenCalled();
  });

  it('rejects a document_url on the wrong host as unsupported_url', async () => {
    const ctx = createMockContext({ errors: risGetDocument.errors });
    const input = risGetDocument.input.parse({
      document_url: 'https://example.com/Dokumente/Bundesnormen/NOR40262691/NOR40262691.html',
    });
    const err = await captureError(risGetDocument.handler(input, ctx));
    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.data).toMatchObject({ reason: 'unsupported_url' });
    expect(err.message).toContain(
      'only https://www.ris.bka.gv.at or https://ogd.ris.bka.gv.at URLs are fetchable',
    );
    expect(fetchDocumentContent).not.toHaveBeenCalled();
  });

  it('rejects a document_url outside the /Dokumente/ tree as unsupported_url', async () => {
    const ctx = createMockContext({ errors: risGetDocument.errors });
    const input = risGetDocument.input.parse({
      document_url: 'https://www.ris.bka.gv.at/GeltendeFassung.wxe?Abfrage=Bundesnormen',
    });
    const err = await captureError(risGetDocument.handler(input, ctx));
    expect(err.data).toMatchObject({ reason: 'unsupported_url' });
    expect(err.message).toContain('outside the /Dokumente/ tree');
    expect(fetchDocumentContent).not.toHaveBeenCalled();
  });

  // Widening the accepted filename set is the whole security surface of this tool: a stem
  // that is neither the document number nor a companion document is content the tool would
  // fetch blind. The host + /Dokumente/ allowlist is unchanged and still rejects everything
  // outside it (the two cases above).
  it.each([
    ['an unknown filename prefix', 'Beilagen_0001_9D11747B_A91B_4FCA_BFD4_3F08E37B1D15.html'],
    ['a companion prefix with a non-UUID tail', 'Materialien_0001_not-a-uuid.html'],
    ['a companion prefix with no ordinal', 'Materialien_9D11747B_A91B_4FCA_BFD4_3F08E37B1D15.html'],
    ['a bare sibling filename', 'index.html'],
    ['a percent-encoded traversal out of the document folder', '..%2F..%2Fetc%2Fpasswd.html'],
    ['a double-encoded traversal', '..%252F..%252Fetc%252Fpasswd.html'],
    // The COO object address is accepted whole or not at all. A prefix or substring match
    // would take every one of these — the first is the shape RIS gives the per-record inline
    // formula images, ~55 per draft record, which must stay unaddressable.
    ['a COO stem carrying an embedded-attachment suffix', 'Material-COO_2026_100_2_1739564.html'],
    ['a COO stem with a trailing extra group', 'COO_2026_100_2_1739564_1739565.html'],
    ['a COO stem with a leading extra group', 'X_COO_2026_100_2_1739564.html'],
    ['a COO stem with a non-numeric group', 'COO_2026_100_2_17395a4.html'],
    ['a COO stem missing a group', 'COO_2026_100_2.html'],
  ])('rejects %s as unsupported_url', async (_label, filename) => {
    const ctx = createMockContext({ errors: risGetDocument.errors });
    const input = risGetDocument.input.parse({
      document_url: `https://www.ris.bka.gv.at/Dokumente/RegV/REGV_0D93A1E0_FE0C_4A35_AC66_1A875F7B9E39/${filename}`,
    });
    const err = await captureError(risGetDocument.handler(input, ctx));
    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.data).toMatchObject({ reason: 'unsupported_url' });
    expect(err.message).toContain('nor one of its companion documents');
    expect(fetchDocumentContent).not.toHaveBeenCalled();
  });

  // The three refusal causes ask different things of the caller, so each names itself. The
  // filename-shape message used to be the only one, and it told a caller holding a refused
  // materials[].url to pass a URL exactly as a result returned it — which is what they did.
  it.each([
    [
      'an unrenderable extension',
      'Materialien_0001_9D11747B_A91B_4FCA_BFD4_3F08E37B1D15.exe',
      'does not end in a RIS rendition extension',
    ],
    ['the inline formula images', 'Temp32a40c13-0e52-4a37-929c-9a7ec2216f11.0001.gif', 'extension'],
    ['a per-record inline image', 'ff25afc0-fb98-4fca-8fd6-af3cae338755.img1is.jpg', 'extension'],
  ])('rejects %s naming the extension as the cause', async (_label, filename, expected) => {
    const ctx = createMockContext({ errors: risGetDocument.errors });
    const input = risGetDocument.input.parse({
      document_url: `https://www.ris.bka.gv.at/Dokumente/RegV/REGV_0D93A1E0_FE0C_4A35_AC66_1A875F7B9E39/${filename}`,
    });
    const err = await captureError(risGetDocument.handler(input, ctx));
    expect(err.data).toMatchObject({ reason: 'unsupported_url' });
    expect(err.message).toContain(expected);
    expect(fetchDocumentContent).not.toHaveBeenCalled();
  });

  it('rejects a companion filename nested below the document folder as unsupported_url', async () => {
    const ctx = createMockContext({ errors: risGetDocument.errors });
    const input = risGetDocument.input.parse({
      document_url:
        'https://www.ris.bka.gv.at/Dokumente/RegV/REGV_0D93A1E0_FE0C_4A35_AC66_1A875F7B9E39/Materialien_0001_9D11747B_A91B_4FCA_BFD4_3F08E37B1D15/payload.html',
    });
    const err = await captureError(risGetDocument.handler(input, ctx));
    expect(err.data).toMatchObject({ reason: 'unsupported_url' });
    expect(err.message).toContain('nests below the document folder');
    expect(fetchDocumentContent).not.toHaveBeenCalled();
  });

  // Widening the filename set does not widen the host or path guard: a companion stem the
  // tool now accepts is still only reachable on the one allowlisted origin, inside
  // /Dokumente/. Every case here carries a filename the tool would fetch on the real host.
  const COMPANION = 'COO_2026_100_2_1739564.html';
  it.each([
    ['a host suffix', `https://www.ris.bka.gv.at.evil.example/Dokumente/Begut/B/${COMPANION}`],
    ['a host prefix', `https://evil-www.ris.bka.gv.at/Dokumente/Begut/B/${COMPANION}`],
    [
      'a userinfo-disguised host',
      `https://www.ris.bka.gv.at@evil.example/Dokumente/Begut/B/${COMPANION}`,
    ],
    ['a non-default port', `https://www.ris.bka.gv.at:8443/Dokumente/Begut/B/${COMPANION}`],
    ['an IDN homoglyph host', `https://www.ris.bka.gv.аt/Dokumente/Begut/B/${COMPANION}`],
    ['plain http', `http://www.ris.bka.gv.at/Dokumente/Begut/B/${COMPANION}`],
    ['a file: URL', `file:///Dokumente/Begut/B/${COMPANION}`],
    ['an ftp: URL', `ftp://www.ris.bka.gv.at/Dokumente/Begut/B/${COMPANION}`],
  ])('still rejects %s carrying an accepted companion filename', async (_label, documentUrl) => {
    const ctx = createMockContext({ errors: risGetDocument.errors });
    const input = risGetDocument.input.parse({ document_url: documentUrl });
    const err = await captureError(risGetDocument.handler(input, ctx));
    expect(err.data).toMatchObject({ reason: 'unsupported_url' });
    expect(err.message).toContain(
      'only https://www.ris.bka.gv.at or https://ogd.ris.bka.gv.at URLs are fetchable',
    );
    expect(fetchDocumentContent).not.toHaveBeenCalled();
  });

  it.each([
    ['a raw traversal, normalized out of the tree by the URL parser', '../../../etc/passwd.html'],
    ['a backslash traversal', '..\\..\\..\\etc\\passwd.html'],
  ])('still rejects %s off the allowlisted host', async (_label, tail) => {
    const ctx = createMockContext({ errors: risGetDocument.errors });
    const input = risGetDocument.input.parse({
      document_url: `https://www.ris.bka.gv.at/Dokumente/Begut/BEGUT_COO_2026_100_2_1907098/${tail}`,
    });
    const err = await captureError(risGetDocument.handler(input, ctx));
    expect(err.data).toMatchObject({ reason: 'unsupported_url' });
    expect(err.message).toContain('outside the /Dokumente/ tree');
    expect(fetchDocumentContent).not.toHaveBeenCalled();
  });

  it('rejects an overlong-UTF-8 encoded separator as a malformed escape', async () => {
    const ctx = createMockContext({ errors: risGetDocument.errors });
    const input = risGetDocument.input.parse({
      document_url:
        'https://www.ris.bka.gv.at/Dokumente/Begut/BEGUT_COO_2026_100_2_1907098/..%c0%af..%c0%afetc%c0%afpasswd.html',
    });
    const err = await captureError(risGetDocument.handler(input, ctx));
    expect(err.data).toMatchObject({ reason: 'unsupported_url' });
    expect(err.message).toContain('malformed % escape');
    expect(fetchDocumentContent).not.toHaveBeenCalled();
  });

  it('rejects a fullwidth-solidus traversal as a non-addressable filename', async () => {
    const ctx = createMockContext({ errors: risGetDocument.errors });
    const input = risGetDocument.input.parse({
      document_url:
        'https://www.ris.bka.gv.at/Dokumente/Begut/BEGUT_COO_2026_100_2_1907098/..／..／etc／passwd.html',
    });
    const err = await captureError(risGetDocument.handler(input, ctx));
    expect(err.data).toMatchObject({ reason: 'unsupported_url' });
    expect(err.message).toContain('nor one of its companion documents');
    expect(fetchDocumentContent).not.toHaveBeenCalled();
  });

  // Both decode sites in parseDocumentUrl are caller-reachable, and `decodeURIComponent`
  // throws a native URIError on a malformed escape. Escaping the errors-as-values boundary
  // would strand the caller with a contract-less "URI malformed" and no recovery hint.
  it('rejects malformed percent-encoding in the document-number position as unsupported_url', async () => {
    const err = await contractError(risGetDocument, {
      document_url: 'https://www.ris.bka.gv.at/Dokumente/Bundesnormen/%ZZ/%ZZ.html',
    });
    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.data).toMatchObject({ reason: 'unsupported_url' });
    expect(err.message).toContain('malformed % escape');
    expect(err.data?.recovery).toMatchObject({
      hint: expect.stringContaining('content_urls'),
    });
    expect(fetchDocumentContent).not.toHaveBeenCalled();
  });

  it('rejects malformed percent-encoding in the filename position as unsupported_url', async () => {
    const ctx = createMockContext({ errors: risGetDocument.errors });
    const input = risGetDocument.input.parse({
      // The document-number segment decodes cleanly — only the trailing filename is malformed.
      document_url: 'https://www.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40262691/%E0%A4%A.html',
    });
    const err = await captureError(risGetDocument.handler(input, ctx));
    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.data).toMatchObject({ reason: 'unsupported_url' });
    expect(err.message).toContain('malformed % escape');
    expect(fetchDocumentContent).not.toHaveBeenCalled();
  });
});

describe('risGetDocument — the two RIS content origins (#43)', () => {
  /**
   * A live Begut search page trimmed to one record — RIS now hands out every rendition and
   * companion URL on `ogd.ris.bka.gv.at`, so these are the URLs a caller copies verbatim.
   */
  const [hit] = parseSearchResponse(JSON.parse(fixture('search-begut-ogd.json')) as unknown).hits;
  const MAIN_URL = hit?.contentUrls.html as string;
  const MATERIAL_URL = hit?.contentReferences.find((ref) => ref.type === 'Material')?.urls
    .html as string;

  it('carries ogd.ris.bka.gv.at URLs in the fixture', () => {
    expect(MAIN_URL).toMatch(/^https:\/\/ogd\.ris\.bka\.gv\.at\/Dokumente\/Begut\//u);
    expect(MATERIAL_URL).toMatch(
      /^https:\/\/ogd\.ris\.bka\.gv\.at\/Dokumente\/Begut\/.+\/Materialien_/u,
    );
  });

  it('resolves a main-document URL copied verbatim from a result', async () => {
    fetchDocumentContent.mockResolvedValue({ text: '<p>Body</p>', byteSize: 11, url: MAIN_URL });
    const result = await runToolContract(risGetDocument, { document_url: MAIN_URL });

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      application: 'Begut',
      document_number: 'BEGUT_E811DCEF_7477_4213_9E06_D51ABE13740A',
      kind: 'full',
    });
    expect(fetchDocumentContent).toHaveBeenCalledOnce();
  });

  it('resolves a draft companion materials[].url copied verbatim from a result', async () => {
    fetchDocumentContent.mockResolvedValue({
      text: '<p>Erläuterungen</p>',
      byteSize: 20,
      url: 'x',
    });
    const result = await runToolContract(risGetDocument, { document_url: MATERIAL_URL });

    expect(result.isError).not.toBe(true);
    const stem = MATERIAL_URL.split('/')
      .pop()
      ?.replace(/\.html$/u, '');
    expect(fetchDocumentContent).toHaveBeenCalledWith(
      expect.stringContaining(
        `/Dokumente/Begut/BEGUT_E811DCEF_7477_4213_9E06_D51ABE13740A/${stem}.html`,
      ),
      expect.anything(),
    );
  });

  it('parses both origins to the same document', () => {
    const www = MAIN_URL.replace('https://ogd.', 'https://www.');
    expect(parseDocumentUrl(MAIN_URL, 'https://www.ris.bka.gv.at')).toEqual(
      parseDocumentUrl(www, 'https://www.ris.bka.gv.at'),
    );
  });

  it.each([
    ['another bka.gv.at host', 'https://data.bka.gv.at/Dokumente/Begut/B/B.html'],
    ['the bare ris.bka.gv.at host', 'https://ris.bka.gv.at/Dokumente/Begut/B/B.html'],
    ['plain http on the OGD host', 'http://ogd.ris.bka.gv.at/Dokumente/Begut/B/B.html'],
    ['an OGD-host suffix', 'https://ogd.ris.bka.gv.at.evil.example/Dokumente/Begut/B/B.html'],
    ['an OGD-host lookalike', 'https://ogd-ris.bka.gv.at/Dokumente/Begut/B/B.html'],
    [
      'a non-default port on the OGD host',
      'https://ogd.ris.bka.gv.at:8443/Dokumente/Begut/B/B.html',
    ],
  ])('still rejects %s as unsupported_url', async (_label, documentUrl) => {
    const result = await runToolContract(risGetDocument, { document_url: documentUrl });
    expect(result.isError).toBe(true);
    const { error } = result.structuredContent as {
      error: { data?: { reason?: string }; message: string };
    };
    expect(error.data?.reason).toBe('unsupported_url');
    expect(error.message).toContain(
      'only https://www.ris.bka.gv.at or https://ogd.ris.bka.gv.at URLs are fetchable',
    );
    expect(fetchDocumentContent).not.toHaveBeenCalled();
  });
});

describe('risGetDocument — the content host (#75)', () => {
  const PATH = '/Dokumente/Bundesnormen/NOR40264172/NOR40264172.html';

  // www. answers automated clients with a bot-check page, so a URL a caller copied from an
  // older result — or from a browser — is only readable because the origin it arrived on is
  // dropped and the rendition is fetched from the configured content host.
  it.each([
    ['www.', `https://www.ris.bka.gv.at${PATH}`],
    ['ogd.', `https://ogd.ris.bka.gv.at${PATH}`],
  ])('fetches a document_url on %s from the default content host', async (_label, url) => {
    fetchDocumentContent.mockResolvedValue({ text: '<p>Body</p>', byteSize: 11, url });
    const result = await runToolContract(risGetDocument, { document_url: url });

    expect(result.isError).not.toBe(true);
    expect(fetchDocumentContent).toHaveBeenCalledOnce();
    const fetched = new URL(fetchDocumentContent.mock.calls[0]?.[0] as string);
    expect(fetched.origin).toBe('https://ogd.ris.bka.gv.at');
    expect(fetched.pathname).toBe(PATH);
  });

  it('maps a bot-check page to content_host_blocked — not retryable, operator recovery on both surfaces', async () => {
    fetchDocumentContent.mockRejectedValue(
      configurationError(
        'RIS content host https://www.ris.bka.gv.at answered with a bot-check page instead of the document.',
        { reason: 'content_host_blocked', retryable: false },
      ),
    );
    const result = await runToolContract(risGetDocument, {
      document_number: 'NOR40264172',
      application: 'BrKons',
    });

    expect(result.isError).toBe(true);
    const { error } = result.structuredContent as { error: WireError };
    expect(error.code).toBe(JsonRpcErrorCode.ConfigurationError);
    expect(error.data).toMatchObject({ reason: 'content_host_blocked', retryable: false });
    const hint = (error.data?.recovery as { hint?: string } | undefined)?.hint ?? '';
    expect(hint).toContain('RIS_CONTENT_BASE_URL');
    expect(hint).toContain('https://ogd.ris.bka.gv.at');
    expect(hint).toContain('server operator');

    const text = readCommonMark(contentText(result));
    expect(text).toContain(error.message);
    expect(text).toContain(hint);
    expect(text).toContain('reason content_host_blocked · not retryable');
  });
});

// Records hand out an ELI or a Dokument.wxe web view as document_url (and eli). Each names one
// document, which the tool reads as that document's application and number — the link itself is
// never fetched (#111). The reader's grammar is tabled in document-link.test.ts; these prove the
// wiring on both surfaces.
describe('risGetDocument — a record’s document_url or eli as document_url (#111)', () => {
  it.each([
    [
      'a Vfgh web view',
      'https://ogd.ris.bka.gv.at/Dokument.wxe?Abfrage=Vfgh&Dokumentnummer=JFR_20261007_26G00167_01',
      'Vfgh',
      'JFR_20261007_26G00167_01',
    ],
    [
      'a web view whose Abfrage is not the application code',
      'https://ogd.ris.bka.gv.at/Dokument.wxe?Abfrage=Gemeinderecht&Dokumentnummer=GEMRE_KA_20701_000__902__2020_me_',
      'Gr',
      'GEMRE_KA_20701_000__902__2020_me_',
    ],
    [
      'a consolidated ELI on ris.bka.gv.at',
      'https://ris.bka.gv.at/eli/bgbl/i/1999/165/A2P4/NOR40212006',
      'BrKons',
      'NOR40212006',
    ],
    [
      'a federal gazette ELI',
      'https://ogd.ris.bka.gv.at/eli/bgbl/II/2026/317/20261103',
      'BgblAuth',
      'BGBLA_2026_II_317',
    ],
    [
      'a state gazette ELI',
      'https://ogd.ris.bka.gv.at/eli/lgbl/SA/2026/103/20261104',
      'LgblAuth',
      'LGBLA_SA_20261104_103',
    ],
    [
      'a Niederösterreich consolidated ELI',
      'https://ogd.ris.bka.gv.at/eli/lgbl/NI/0824/A13/LNO40086080',
      'LrKons',
      'LNO40086080',
    ],
    [
      'a state gazette ELI with a lowercase state code',
      'https://ogd.ris.bka.gv.at/eli/lgbl/ka/2014/10/20140228',
      'LgblAuth',
      'LGBLA_KA_20140228_10',
    ],
    [
      'a Vfgh web view on ris.bka.gv.at, where a browser lands',
      'https://ris.bka.gv.at/Dokument.wxe?Abfrage=Vfgh&Dokumentnummer=JFR_20261007_26G00167_01',
      'Vfgh',
      'JFR_20261007_26G00167_01',
    ],
    [
      'a Gemeinderecht web view on ris.bka.gv.at',
      'https://ris.bka.gv.at/Dokument.wxe?Abfrage=Gemeinderecht&Dokumentnummer=GEMRE_KA_20701_000__902__2020_me_',
      'Gr',
      'GEMRE_KA_20701_000__902__2020_me_',
    ],
    // Nothing is fetched from the link, so plain http reads like https.
    [
      'a web view over plain http',
      'http://ogd.ris.bka.gv.at/Dokument.wxe?Abfrage=Vfgh&Dokumentnummer=JFR_20261007_26G00167_01',
      'Vfgh',
      'JFR_20261007_26G00167_01',
    ],
    [
      'an ELI over plain http',
      'http://www.ris.bka.gv.at/eli/bgbl/II/2026/317/20261103',
      'BgblAuth',
      'BGBLA_2026_II_317',
    ],
  ])('reads %s like its number + application', async (_label, link, application, number) => {
    serveRendition('<h2>§ 1</h2><p>Text des Dokuments</p>');
    const byLink = await runToolContract(risGetDocument, { document_url: link });
    const fetchedByLink = fetchDocumentContent.mock.calls.map(([url]) => url as string);
    fetchDocumentContent.mockClear();
    const byNumber = await runToolContract(risGetDocument, {
      document_number: number,
      application,
    });

    expect(byLink.isError).not.toBe(true);
    expect(byLink.structuredContent).toMatchObject({
      application,
      document_number: number,
      kind: 'full',
    });
    expect(byLink.structuredContent).toEqual(byNumber.structuredContent);
    expect(byLink.content).toEqual(byNumber.content);
    // One fetch, of the rendition the number names on the content host — never the link.
    expect(fetchedByLink).toEqual(fetchDocumentContent.mock.calls.map(([url]) => url as string));
    expect(fetchedByLink).toHaveLength(1);
    const fetched = new URL(fetchedByLink[0] as string);
    expect(fetched.origin).toBe('https://ogd.ris.bka.gv.at');
    expect(fetched.pathname).toMatch(/^\/Dokumente\/[^/]+\/[^/]+\/[^/]+\.html$/u);
  });

  it.each([
    ['a consolidated ELI', 'https://ris.bka.gv.at/eli/bgbl/i/1999/165/A2P4/NOR40212006'],
    ['a gazette ELI', 'https://ogd.ris.bka.gv.at/eli/bgbl/II/2026/317/20261103'],
    [
      'a web view',
      'https://ogd.ris.bka.gv.at/Dokument.wxe?Abfrage=Vfgh&Dokumentnummer=JFR_20261007_26G00167_01',
    ],
    [
      'a rendition URL',
      'https://ogd.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40212006/NOR40212006.html',
    ],
  ])(
    'reads %s without the mark ending the sentence it was copied from (#147)',
    async (_label, link) => {
      serveRendition('<h2>§ 1</h2><p>Text des Dokuments</p>');
      const bare = await runToolContract(risGetDocument, { document_url: link });
      expect(bare.structuredContent).toMatchObject({ kind: 'full' });
      for (const mark of ['.', ',', ';', ':', '!', '…', '. ']) {
        const marked = await runToolContract(risGetDocument, { document_url: `${link}${mark}` });
        expect(marked.structuredContent, mark).toEqual(bare.structuredContent);
        expect(marked.content, mark).toEqual(bare.content);
      }
      expect(new Set(fetchDocumentContent.mock.calls.map(([url]) => url)).size).toBe(1);
    },
  );

  it('takes a document number as given, its full stop included (#147)', async () => {
    serveRendition('<p>Text des Dokuments</p>');
    await runToolContract(risGetDocument, {
      document_number: 'NOR40212006.',
      application: 'BrKons',
    });
    expect(fetchDocumentContent.mock.calls[0]?.[0]).toContain('/NOR40212006./');
  });

  it('reads a link for urls_only without fetching anything', async () => {
    const result = await runToolContract(risGetDocument, {
      document_url: 'https://ogd.ris.bka.gv.at/eli/bgbl/II/2026/317/20261103',
      format: 'urls_only',
    });

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      application: 'BgblAuth',
      document_number: 'BGBLA_2026_II_317',
      authentic_pdf_url:
        'https://ogd.ris.bka.gv.at/Dokumente/BgblAuth/BGBLA_2026_II_317/BGBLA_2026_II_317.pdfsig',
    });
    expect(fetchDocumentContent).not.toHaveBeenCalled();
  });

  // A link in the family, in a shape the reader does not read, names its cause; a link outside
  // it falls through to the /Dokumente/ parse, whose refusals are unchanged.
  it.each([
    [
      'a web view with Abfrage=Gr, the code rather than the name RIS writes',
      'https://ogd.ris.bka.gv.at/Dokument.wxe?Abfrage=Gr&Dokumentnummer=GEMRE_KA_20701_000__902__2020_me_',
      'Abfrage',
    ],
    [
      'a web view whose Abfrage names no application',
      'https://ogd.ris.bka.gv.at/Dokument.wxe?Abfrage=Foo&Dokumentnummer=JFR_20261007_26G00167_01',
      'Abfrage',
    ],
    [
      'a web view with no Dokumentnummer',
      'https://ogd.ris.bka.gv.at/Dokument.wxe?Abfrage=Vfgh',
      'Dokumentnummer',
    ],
    ['a work-level ELI', 'https://ris.bka.gv.at/eli/bgbl/i/1999/165', 'ELI'],
    [
      'a web view on a port other than the default',
      'https://ogd.ris.bka.gv.at:8443/Dokument.wxe?Abfrage=Vfgh&Dokumentnummer=JFR_20261007_26G00167_01',
      'default port',
    ],
    [
      'an ELI over http on the https port',
      'http://ogd.ris.bka.gv.at:443/eli/bgbl/II/2026/317/20261103',
      'default port',
    ],
  ])('refuses %s as unsupported_url, naming the cause', async (_label, link, cause) => {
    const error = await contractError(risGetDocument, { document_url: link });

    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.data?.reason).toBe('unsupported_url');
    const reading = readDocumentLink(link);
    if (reading === null || !('error' in reading)) throw new Error('expected a reader refusal');
    expect(error.message).toBe(`document_url is not readable — ${reading.error}`);
    expect(reading.error).toContain(cause);
    expect(error.data?.recovery).toMatchObject({ hint: expect.stringContaining('eli') });
    expect(fetchDocumentContent).not.toHaveBeenCalled();
  });

  it.each([
    [
      'a GeltendeFassung.wxe law view',
      'https://www.ris.bka.gv.at/GeltendeFassung.wxe?Abfrage=Bundesnormen&Gesetzesnummer=10001597',
      'outside the /Dokumente/ tree',
    ],
    [
      'a JudikaturEntscheidung.wxe view',
      'https://ogd.ris.bka.gv.at/JudikaturEntscheidung.wxe?Abfrage=Vfgh&Dokumentnummer=JFT_20261007_26G00167_00',
      'outside the /Dokumente/ tree',
    ],
    [
      'a web view on another host',
      'https://example.com/Dokument.wxe?Abfrage=Vfgh&Dokumentnummer=JFR_20261007_26G00167_01',
      'URLs are fetchable',
    ],
    [
      'an ELI on another host',
      'https://eur-lex.europa.eu/eli/reg/2016/679/oj',
      'URLs are fetchable',
    ],
  ])('refuses %s as unsupported_url, as before', async (_label, link, cause) => {
    expect(readDocumentLink(link)).toBeNull();
    const error = await contractError(risGetDocument, { document_url: link });

    expect(error.data?.reason).toBe('unsupported_url');
    expect(error.message).toContain(cause);
    expect(fetchDocumentContent).not.toHaveBeenCalled();
  });
});

describe('risGetDocument — format handling', () => {
  it('converts the HTML rendition to markdown by default', async () => {
    fetchDocumentContent.mockResolvedValue({
      text: '<p>Hello <b>World</b></p>',
      byteSize: 25,
      contentType: 'text/html',
      url: 'https://www.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40262691/NOR40262691.html',
    });
    const ctx = createMockContext({ errors: risGetDocument.errors });
    const input = risGetDocument.input.parse({
      document_number: 'NOR40262691',
      application: 'BrKons',
    });
    const result = await risGetDocument.handler(input, ctx);
    expect(result.format).toBe('markdown');
    expect(result.text).toContain('World');
    expect(result.text).not.toContain('<b>');
    expect(result.binding_status).toBe('consolidated_informational');
    expect(fetchDocumentContent).toHaveBeenCalledWith(expect.stringContaining('.html'), ctx);
  });

  it('returns the raw HTML rendition unconverted for format: html', async () => {
    const html = '<p>Hello <b>World</b></p>';
    fetchDocumentContent.mockResolvedValue({ text: html, byteSize: html.length, url: 'https://x' });
    const ctx = createMockContext({ errors: risGetDocument.errors });
    const input = risGetDocument.input.parse({
      document_number: 'NOR40262691',
      application: 'BrKons',
      format: 'html',
    });
    const result = await risGetDocument.handler(input, ctx);
    expect(result.text).toBe(html);
    expect(fetchDocumentContent).toHaveBeenCalledWith(expect.stringContaining('.html'), ctx);
  });

  it('fetches the XML rendition and returns it raw for format: xml', async () => {
    const xml = '<Dokument><Titel>Test</Titel></Dokument>';
    fetchDocumentContent.mockResolvedValue({ text: xml, byteSize: xml.length, url: 'https://x' });
    const ctx = createMockContext({ errors: risGetDocument.errors });
    const input = risGetDocument.input.parse({
      document_number: 'NOR40262691',
      application: 'BrKons',
      format: 'xml',
    });
    const result = await risGetDocument.handler(input, ctx);
    expect(result.text).toBe(xml);
    expect(fetchDocumentContent).toHaveBeenCalledWith(expect.stringContaining('.xml'), ctx);
  });

  it('returns every rendition URL and skips the fetch for format: urls_only', async () => {
    const ctx = createMockContext({ errors: risGetDocument.errors });
    const input = risGetDocument.input.parse({
      document_number: 'NOR40262691',
      application: 'BgblAuth',
      format: 'urls_only',
    });
    const result = await risGetDocument.handler(input, ctx);
    expect(result.text).toBeUndefined();
    expect(result.binding_status).toBe('authentic');
    expect(result.content_urls.html).toBe(
      'https://ogd.ris.bka.gv.at/Dokumente/BgblAuth/NOR40262691/NOR40262691.html',
    );
    expect(result.content_urls.pdf).toBe(
      'https://ogd.ris.bka.gv.at/Dokumente/BgblAuth/NOR40262691/NOR40262691.pdf',
    );
    expect(result.content_urls.rtf).toBe(
      'https://ogd.ris.bka.gv.at/Dokumente/BgblAuth/NOR40262691/NOR40262691.rtf',
    );
    expect(result.content_urls.xml).toBe(
      'https://ogd.ris.bka.gv.at/Dokumente/BgblAuth/NOR40262691/NOR40262691.xml',
    );
    // BgblAuth is authentic-binding — the signed .pdfsig is derived from the .pdf URL.
    expect(result.authentic_pdf_url).toBe(
      'https://ogd.ris.bka.gv.at/Dokumente/BgblAuth/NOR40262691/NOR40262691.pdfsig',
    );
    expect(fetchDocumentContent).not.toHaveBeenCalled();
  });

  it('resolves a main-document rendition document_url and fetches it', async () => {
    fetchDocumentContent.mockResolvedValue({
      text: '<p>Body</p>',
      byteSize: 11,
      url: 'https://www.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40262691/NOR40262691.html',
    });
    const ctx = createMockContext({ errors: risGetDocument.errors });
    const input = risGetDocument.input.parse({
      document_url: 'https://www.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40262691/NOR40262691.html',
    });
    const result = await risGetDocument.handler(input, ctx);
    // Reverse-mapped from the URL's path segment; the fetch is not over-rejected.
    expect(result.application).toBe('BrKons');
    expect(result.document_number).toBe('NOR40262691');
    expect(fetchDocumentContent).toHaveBeenCalledWith(expect.stringContaining('.html'), ctx);
  });

  it('reads a blank document_url beside document_number + application as unset, not as a second address', async () => {
    // Unlike the search tools' text filters, a blank addressing field never widens anything:
    // it cannot select a document, so a form client's empty document_url stays harmless.
    fetchDocumentContent.mockResolvedValue({ text: '<p>Body</p>', byteSize: 11, url: 'https://x' });
    const result = await runToolContract(risGetDocument, {
      application: 'BrKons',
      document_number: 'NOR40262691',
      document_url: '',
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      application: 'BrKons',
      document_number: 'NOR40262691',
    });
    expect(contentText(result)).toContain('Body');
    expect(fetchDocumentContent).toHaveBeenCalledOnce();
  });

  it('reads blank optional addressing/format fields as omitted while keeping whitespace rejected (#138)', async () => {
    const url = 'https://www.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40262691/NOR40262691.html';
    fetchDocumentContent.mockResolvedValue({ text: '<p>Body</p>', byteSize: 11, url });

    // { document_url, application: "" } succeeds identically to omitting application.
    const urlWithBlankApp = await runToolContract(risGetDocument, {
      application: '' as never,
      document_url: url,
    });
    expect(urlWithBlankApp.isError).not.toBe(true);
    expect(urlWithBlankApp.structuredContent).toMatchObject({
      application: 'BrKons',
      document_number: 'NOR40262691',
      format: 'markdown',
    });
    expect(contentText(urlWithBlankApp)).toContain('Body');

    // { document_url, application: "", document_number: "", format: "" } succeeds with default format.
    const urlWithAllBlank = await runToolContract(risGetDocument, {
      application: '' as never,
      document_number: '',
      document_url: url,
      format: '' as never,
    });
    expect(urlWithAllBlank.isError).not.toBe(true);
    expect(urlWithAllBlank.structuredContent).toEqual(urlWithBlankApp.structuredContent);
    expect(contentText(urlWithAllBlank)).toBe(contentText(urlWithBlankApp));

    const inferred = await runToolContract(risGetDocument, {
      application: '' as never,
      document_number: 'NOR40262691',
      document_url: '',
    });
    expect(inferred.structuredContent).toEqual(urlWithBlankApp.structuredContent);
    expect(inferred.content).toEqual(urlWithBlankApp.content);

    fetchDocumentContent.mockClear();
    const missingApp = await contractError(risGetDocument, {
      application: '' as never,
      document_number: 'UNKNOWN_1',
    });
    expect(missingApp.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(missingApp.data).toMatchObject({ reason: 'invalid_addressing' });
    expect(fetchDocumentContent).not.toHaveBeenCalled();

    // Whitespace-only addressing values still fail: plain strings hit invalid_addressing, enum hits -32602.
    const wsUrl = await contractError(risGetDocument, {
      application: 'BrKons',
      document_number: 'NOR40262691',
      document_url: '   ',
    });
    expect(wsUrl.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(wsUrl.data).toMatchObject({ reason: 'invalid_addressing' });
    expect(wsUrl.message).toContain('not both addressing modes');

    const wsDocNum = await contractError(risGetDocument, {
      application: 'BrKons',
      document_number: '   ',
    });
    expect(wsDocNum.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(wsDocNum.data).toMatchObject({ reason: 'invalid_addressing' });

    const wsApp = await runToolContract(risGetDocument, {
      application: '   ' as never,
      document_url: url,
    });
    expectArgumentRejection(wsApp, ['application: Invalid option']);
    expect(fetchDocumentContent).not.toHaveBeenCalled();
  });
});

describe('risGetDocument — companion documents (materials)', () => {
  const FOLDER =
    'https://www.ris.bka.gv.at/Dokumente/Begut/BEGUT_8E53444F_FF2D_4C7A_944B_B79785E8F290';
  const ERLAEUTERUNGEN = 'Materialien_0001_2716E555_EB43_4642_A87A_3CF88FFCDB08';

  /** Resolve a companion document_url against canned rendition text. */
  async function callWithUrl(
    documentUrl: string,
    format?: 'markdown' | 'html' | 'xml' | 'urls_only',
  ) {
    fetchDocumentContent.mockResolvedValue({
      text: '<h1>Erläuterungen</h1><p>Zu Artikel 1</p>',
      byteSize: 40,
      url: documentUrl,
    });
    const ctx = createMockContext({ errors: risGetDocument.errors });
    const input = risGetDocument.input.parse({
      document_url: documentUrl,
      ...(format !== undefined && { format }),
    });
    return { ctx, result: await risGetDocument.handler(input, ctx) };
  }

  // A companion's filename is opaque and per-record, so the URL from a ris_search_drafts
  // record's materials is the only handle — reconstructing {documentNumber}.{ext} fetches
  // the bill instead. That substitution is what #6 stopped by rejecting the URL outright;
  // the fetch now carries the companion stem through.
  it('fetches the companion rendition itself, not the parent document', async () => {
    const { ctx, result } = await callWithUrl(`${FOLDER}/${ERLAEUTERUNGEN}.html`);

    expect(fetchDocumentContent).toHaveBeenCalledWith(
      onContentHost(`${FOLDER}/${ERLAEUTERUNGEN}.html`),
      ctx,
    );
    expect(result.text).toContain('Erläuterungen');
    expect(result.application).toBe('Begut');
    expect(result.document_number).toBe('BEGUT_8E53444F_FF2D_4C7A_944B_B79785E8F290');
  });

  it.each([
    ['Materialien', `${FOLDER}/Materialien_0002_55843001_EEE2_4D11_AFF3_79A7A2A9D637.rtf`],
    ['Schreiben', `${FOLDER}/Schreiben_0002_C0BFE98B_E9CD_4ABB_A7C2_A339C59413FB.pdf`],
    ['Anlagen', `${FOLDER}/Anlagen_0001_3B3F31A7_CD7C_49D0_A5F6_D08C607C1620.xml`],
  ])('accepts a %s_ companion URL whatever rendition it names', async (_prefix, documentUrl) => {
    // The requested format still selects the rendition, exactly as for a main document —
    // markdown reads the companion's HTML twin rather than the .rtf/.pdf/.xml passed in.
    const { ctx } = await callWithUrl(documentUrl);
    const stem = documentUrl
      .split('/')
      .pop()
      ?.replace(/\.\w+$/u, '');
    expect(fetchDocumentContent).toHaveBeenCalledWith(onContentHost(`${FOLDER}/${stem}.html`), ctx);
  });

  it('fetches the companion XML rendition for format: xml', async () => {
    const { ctx } = await callWithUrl(`${FOLDER}/${ERLAEUTERUNGEN}.html`, 'xml');
    expect(fetchDocumentContent).toHaveBeenCalledWith(
      onContentHost(`${FOLDER}/${ERLAEUTERUNGEN}.xml`),
      ctx,
    );
  });

  // RIS names companions two ways and the ordinal+UUID shape belongs to its 2026 records
  // only: across the full live Begut + RegV corpus (7,185 records, 23,483 companions, drafts
  // from 2003 through 2026) every companion filed before 2026 carries the Fabasoft object
  // address instead — 18,719 of them, four URLs in five that ris_search_drafts hands out.
  const LEGACY_FOLDER = 'https://www.ris.bka.gv.at/Dokumente/Begut/BEGUT_COO_2026_100_2_1907098';
  const LEGACY_COMPANION = 'COO_2026_100_2_1907114';

  it.each([
    ['the Fabasoft object address', LEGACY_FOLDER, LEGACY_COMPANION],
    [
      'an ordinal+UUID stem with no prefix',
      'https://www.ris.bka.gv.at/Dokumente/RegV/REGV_E4CDB2DB_B883_4091_A779_6D901258C2BB',
      '0001_F303A247_1202_45A5_8C35_1B19542E0A7E',
    ],
  ])('fetches a companion named with %s', async (_label, folder, stem) => {
    const { ctx, result } = await callWithUrl(`${folder}/${stem}.html`);

    expect(fetchDocumentContent).toHaveBeenCalledWith(onContentHost(`${folder}/${stem}.html`), ctx);
    expect(result.text).toContain('Erläuterungen');
    expect(result.document_number).toBe(folder.split('/').pop());
  });

  it.each(['markdown', 'html', 'xml'] as const)(
    'serves format: %s from a Fabasoft-named companion URL',
    async (format) => {
      const { ctx, result } = await callWithUrl(`${LEGACY_FOLDER}/${LEGACY_COMPANION}.pdf`, format);
      // The extension passed in is discarded — format picks the rendition, for a legacy-named
      // companion exactly as for a 2026-named one.
      expect(fetchDocumentContent).toHaveBeenCalledWith(
        onContentHost(`${LEGACY_FOLDER}/${LEGACY_COMPANION}.${format === 'xml' ? 'xml' : 'html'}`),
        ctx,
      );
      expect(result.format).toBe(format);
      expect(result.text).toBeDefined();
    },
  );

  it('carries a Fabasoft-named companion’s own content_urls for urls_only', async () => {
    const { result } = await callWithUrl(`${LEGACY_FOLDER}/${LEGACY_COMPANION}.html`, 'urls_only');

    expect(result.content_urls).toEqual({
      xml: onContentHost(`${LEGACY_FOLDER}/${LEGACY_COMPANION}.xml`),
      html: onContentHost(`${LEGACY_FOLDER}/${LEGACY_COMPANION}.html`),
      pdf: onContentHost(`${LEGACY_FOLDER}/${LEGACY_COMPANION}.pdf`),
    });
    expect(result.document_number).toBe('BEGUT_COO_2026_100_2_1907098');
    expect(fetchDocumentContent).not.toHaveBeenCalled();
  });

  // 2,829 of the 23,483 live companions (12.0%) are filed as PDF, or PDF and RTF, with no
  // html or xml twin — nearly all of them review-draft covering letters — and RIS answers 404
  // for a rendition it does not list. The contract's own recovery is written for the
  // document_number + application mode and would send this caller to re-copy an identifier
  // they never passed. markdown reads such a companion's PDF instead (#97), so html and xml
  // point there.
  it.each(['html', 'xml'] as const)(
    'recovers a companion %s 404 by naming the missing rendition and format: markdown',
    async (format) => {
      fetchDocumentContent.mockRejectedValue(
        notFound('RIS content host returned 404.', { url: 'https://x' }),
      );
      const ctx = createMockContext({ errors: risGetDocument.errors });
      const input = risGetDocument.input.parse({
        document_url: `${LEGACY_FOLDER}/COO_2026_100_2_1907117.html`,
        format,
      });
      const err = await captureError(risGetDocument.handler(input, ctx));

      expect(err.code).toBe(JsonRpcErrorCode.NotFound);
      expect(err.data).toMatchObject({ reason: 'document_not_found' });
      expect(err.data?.recovery).toMatchObject({
        hint: expect.stringContaining(`no ${format} rendition`),
      });
      expect(err.data?.recovery).toMatchObject({
        hint: expect.stringContaining('format: markdown'),
      });
      expect(err.data?.recovery).not.toMatchObject({
        hint: expect.stringContaining('document_number'),
      });
      expect(fetchDocumentBytes).not.toHaveBeenCalled();
    },
  );

  it('calls a companion URL stale when its html and its PDF both 404', async () => {
    fetchDocumentContent.mockRejectedValue(
      notFound('RIS content host returned 404.', { url: 'https://x' }),
    );
    fetchDocumentBytes.mockRejectedValue(
      notFound('RIS content host returned 404.', { url: 'https://x' }),
    );
    const ctx = createMockContext({ errors: risGetDocument.errors });
    const input = risGetDocument.input.parse({
      document_url: `${LEGACY_FOLDER}/COO_2026_100_2_1907117.html`,
    });
    const err = await captureError(risGetDocument.handler(input, ctx));

    expect(fetchDocumentBytes).toHaveBeenCalledWith(
      onContentHost(`${LEGACY_FOLDER}/COO_2026_100_2_1907117.pdf`),
      ctx,
      expect.objectContaining({ maxBytes: 16 * 1024 * 1024 }),
    );
    expect(err.code).toBe(JsonRpcErrorCode.NotFound);
    expect(err.data).toMatchObject({ reason: 'document_not_found' });
    expect(err.data?.recovery).toMatchObject({
      hint: expect.stringContaining('stale'),
    });
    expect(err.data?.recovery).toMatchObject({
      hint: expect.stringContaining('ris_search_drafts'),
    });
    expect(err.data?.recovery).not.toMatchObject({
      hint: expect.stringContaining('document_number'),
    });
  });

  it('keeps the document-number recovery for a main-document 404', async () => {
    fetchDocumentContent.mockRejectedValue(
      notFound('RIS content host returned 404.', { url: 'https://x' }),
    );
    const err = await contractError(risGetDocument, {
      document_number: 'NOR40262691',
      application: 'BrKons',
    });
    expect(err.data?.recovery).toMatchObject({
      hint: expect.stringContaining('ris_lookup_citation'),
    });
    // A full-text document's html 404 is a wrong number, never a cue to read its PDF.
    expect(fetchDocumentBytes).not.toHaveBeenCalled();
  });

  // RIS 404s the renditions it does not list for a companion: RTF is published for many but
  // not all of them and the signed .pdfsig for none, so advertising either would hand the
  // caller a dead URL.
  it('carries the companion’s own content_urls and no authentic PDF', async () => {
    const { result } = await callWithUrl(`${FOLDER}/${ERLAEUTERUNGEN}.html`, 'urls_only');

    expect(result.content_urls).toEqual({
      xml: onContentHost(`${FOLDER}/${ERLAEUTERUNGEN}.xml`),
      html: onContentHost(`${FOLDER}/${ERLAEUTERUNGEN}.html`),
      pdf: onContentHost(`${FOLDER}/${ERLAEUTERUNGEN}.pdf`),
    });
    expect(result.content_urls.rtf).toBeUndefined();
    expect(result.authentic_pdf_url).toBeUndefined();
  });
});

it('keeps the grade headings and exponent on both markdown surfaces and leaves raw formats alone', async () => {
  const html = fixture('document-brkons-merged.html');
  serveRendition(html);
  const wire = await runToolContract(risGetDocument, {
    application: 'BrKons',
    document_number: 'NOR40274359',
  });
  const { text, byte_size } = wire.structuredContent as { text: string; byte_size: number };
  expect(text).toContain('| in der Gehaltsstufe | A 1 | A 2 |');
  expect(text).toContain('10^5 Pa');
  expect(contentText(wire)).toContain(text);
  expect(byte_size).toBe(Buffer.byteLength(text));
  for (const format of ['html', 'xml'])
    expect((await callTool(html, { format })).result.text).toBe(html);
});

describe('risGetDocument — screen-reader twins (markdown only)', () => {
  // RIS ships each abbreviated citation twice: the visible form in <span aria-hidden="true">
  // and a spelled-out expansion in <span class="sr-only">. Translated as-is they concatenate
  // with no separator, corrupting the legal text and inflating every derived byte figure.
  it('keeps the visible citation and drops its screen-reader expansion', async () => {
    const { result } = await callTool(SR_ONLY_HTML, {});
    const text = result.text as string;

    expect(text).toContain('BGBl. I Nr. 165/1999 zuletzt geändert durch BGBl. I Nr. 70/2024');
    expect(text).not.toContain('Bundesgesetzblatt Teil eins');
    // The heading twins used to concatenate into "§/Artikel/AnlageParagraph/Artikel/Anlage".
    expect(text).toContain('# §/Artikel/Anlage\n');
    expect(text).not.toContain('Paragraph/Artikel/Anlage');
    expect(text).toContain('§ 0');
    expect(text).not.toContain('Paragraph 0');
    // A visible twin wrapping a nested element survives whole.
    expect(text).toContain('(Anm.: §§ 2 und 3 aufgehoben durch BGBl. I Nr. 14/2019)');
    expect(text).not.toContain('Anmerkung,');
  });

  // node-html-markdown swaps to a separate translator collection inside a table cell, so a
  // strip registered only on the top-level collection leaves RIS's Inhaltsverzeichnis and
  // Anmerkungen tables — which carry twins of their own — duplicated.
  it('drops the twins inside table cells too', async () => {
    const { result } = await callTool(SR_ONLY_HTML, {});
    const text = result.text as string;

    expect(text).toContain('Inhaltsverzeichnis');
    expect(text).toContain('§ 1');
    expect(text).not.toContain('Paragraph eins');
    expect(text).toContain('Artikel 1');
    expect(text).not.toContain('Artikel 1, (Verfassungsbestimmung)');
  });

  it('reports byte_size as the real size of the returned text', async () => {
    const { result } = await callTool(SR_ONLY_HTML, {});
    expect(result.byte_size).toBe(new TextEncoder().encode(result.text as string).length);
  });

  // The authentic renditions are what a caller cites from — stripping anything there would
  // corrupt them. The strip lives at the markdown conversion boundary and nowhere else.
  it('passes the html rendition through byte-for-byte, sr-only spans intact', async () => {
    const { result } = await callTool(SR_ONLY_HTML, { format: 'html' });
    expect(result.text).toBe(SR_ONLY_HTML);
    expect(result.text).toContain('class="sr-only"');
    expect(result.text).toContain('Bundesgesetzblatt Teil eins');
  });

  it('passes the xml rendition through byte-for-byte, sr-only spans intact', async () => {
    const xml =
      '<Dokument><Text><span aria-hidden="true">§ 0</span><span class="sr-only">Paragraph 0</span></Text></Dokument>';
    const { result } = await callTool(xml, { format: 'xml' });
    expect(result.text).toBe(xml);
    expect(result.text).toContain('class="sr-only"');
    expect(result.text).toContain('Paragraph 0');
  });
});

/** Indentation plus first token of every non-blank line — the label column of a list. */
function lineHeads(text: string): string[] {
  return text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => /^\s*\S+/u.exec(line)?.[0] ?? '');
}

/** A generated list ordinal standing in front of a statutory label (`1. (2)`, `3. 6.`, `2. b)`). */
const ORDINAL_BEFORE_LABEL = /^\s*\d+\. („?\(\d+[a-z]*\)|„?\d+[a-z]*\.|„?[a-z]{1,2}\))/mu;

describe('risGetDocument — statutory list labels in markdown (#52)', () => {
  // RIS labels every Absatz (span.Absatzzahl) and Ziffer/litera (div.SymE1/2/3) itself; the
  // generated list ordinal in front of it numbered (1a) as "2." and every one-item amendment
  // list as "1.", so a caller quoting "Abs. 2" read a competing "3.".
  it('renders each label once, then one space, then its text, indented by nesting level', async () => {
    const { result } = await callTool(ABSATZ_LISTS_HTML, {});
    const text = result.text as string;
    const paragraph = text.slice(text.indexOf('### § 9.'));

    expect(lineHeads(paragraph)).toEqual([
      '###',
      '(1)',
      '  1.',
      '  2.',
      '  6.',
      '    a)',
      '    b)',
      '    c)',
      // Ziffer 6's Schlussteil, after its litera list, at Ziffer 6's indentation.
      '  In',
      '  7.',
      '(1a)',
      '(2)',
    ]);
    expect(paragraph).toContain('\n(1) Für die Verarbeitung personenbezogener Daten');
    expect(paragraph).toContain('\n  6. Art. 16 (Recht auf Berichtigung)');
    expect(paragraph).toContain(
      '\n    a) in Bezug auf personenbezogene Daten, auf deren Grundlage',
    );
    expect(paragraph).toContain('\n  In allen anderen Fällen ist der Verantwortliche');
    expect(paragraph).toContain('\n(1a) Für die nicht von Abs. 1 erfasste Verarbeitung');
    // No break of any kind between a label and its text.
    for (const line of paragraph.split('\n').slice(1)) {
      if (line.trim() !== '') expect(line).toMatch(/^\s*\S+ \S/u);
    }
  });

  it('never puts a generated ordinal in front of a label', async () => {
    for (const html of [ABSATZ_LISTS_HTML, ORDINALS_HTML, ARTIKEL_SECTIONS_HTML]) {
      const { result } = await callTool(html, {});
      expect(result.text).not.toMatch(ORDINAL_BEFORE_LABEL);
    }
  });

  it('renders one-item amendment lists with their quoted label, Schlussteil at the item indent', async () => {
    const { result } = await callTool(ORDINALS_HTML, {});
    const text = result.text as string;
    const amendments = text.slice(text.indexOf('\n1. Dem § 63'));

    expect(lineHeads(amendments)).toEqual([
      '1.',
      '„(12)',
      '2.',
      '„(5)',
      '  a)',
      '  b)',
      'ermäßigen,',
      'Van',
      'Stocker',
    ]);
    expect(amendments).toContain('\n„(12) § 64 Abs. 5 in der Fassung');
    expect(amendments).toContain('\n„(5) Abweichend von Abs. 1 und 2');
    expect(amendments).toContain('\n  a) 67 Euro je 1 000 l bei Benzin');
  });

  // The rule keys on the label element. A list item without one keeps the converter's
  // marker, whatever its list's class; a labelled item drops it, whatever its list's class.
  it('keeps the generated marker on an item with no statutory label', async () => {
    const { result } = await callTool(
      '<ol class="wai-list"><li><div class="content"><div>Erstens</div></div></li><li><div class="content"><div>Zweitens</div></div></li></ol><ul><li>Punkt</li></ul>',
      {},
    );
    expect(result.text).toBe('1. Erstens\n2. Zweitens\n* Punkt');
  });

  it('drops the generated marker on a labelled item in a list of any class', async () => {
    const { result } = await callTool(
      '<ol><li><div class="SymE1"><div><span aria-hidden="true">4.</span><span class="sr-only">Ziffer 4</span></div></div><div class="content"><div>Vierte Ziffer</div></div></li></ol>',
      {},
    );
    expect(result.text).toBe('4. Vierte Ziffer');
  });

  // RIS's stylesheet defines SymE1–SymE7, one per nesting level below the Absatz.
  it('drops the generated marker below the third nesting level (div.SymE4–SymE7)', async () => {
    for (const [level, label] of [
      [4, 'aaa)'],
      [7, 'aaaaaa)'],
    ] as const) {
      const { result } = await callTool(
        `<ol class="wai-list"><li><div class="SymE${level}"><div>${label}</div></div><div class="content"><div>Tiefe Ebene</div></div></li></ol>`,
        {},
      );
      expect(result.text).toBe(`${label} Tiefe Ebene`);
    }
  });

  it('leaves an item labelled by any other SymE class to the converter', async () => {
    const { result } = await callTool(
      '<ol class="wai-list"><li><div class="SymE0"><div>x)</div></div><div class="content"><div>Text</div></div></li></ol>',
      {},
    );
    expect(result.text).toMatch(/^1\. x\)/u);
  });

  // The generated list used to keep every line apart; without it, a renderer joins two lines
  // that are not separated by a hard break (two trailing spaces) into one paragraph.
  it('keeps every line of a labelled list on its own rendered line', async () => {
    const { result } = await callTool(ABSATZ_LISTS_HTML, {});
    const text = result.text as string;
    const lines = text.slice(text.indexOf('\n(1) Für') + 1).split('\n');

    expect(lines).toHaveLength(11);
    for (const line of lines.slice(0, -1)) expect(line).toMatch(/\S {2}$/u);
    expect(lines.at(-1)).toMatch(/anzuwenden\.$/u);
    expect(text).toContain('besteht.  \n  In allen anderen Fällen');
  });

  it('keeps the hard breaks between the sentences, Ziffern, and notes of one Absatz', async () => {
    const { result } = await callTool(
      '<ol class="wai-absatz-list"><li><div class="content"><div class="Abs"><span class="Absatzzahl">(2)</span>Dazu gehören:</div><ol class="wai-list"><li><div class="SymE1"><div>1.</div></div><div class="content"><div>Satz eins.</div><div>Satz zwei.</div></div></li><li><div class="SymE1"><div>2.</div></div><div class="content"><div>Letzte Ziffer.</div></div></li></ol><p>(Anm.: Abs. 3 aufgehoben)</p></div></li><li><div class="content"><div class="Abs"><span class="Absatzzahl">(4)</span>Weiter.</div></div></li></ol>',
      {},
    );
    expect(result.text).toBe(
      '(2) Dazu gehören:  \n  1. Satz eins.  \n  Satz zwei.  \n  2. Letzte Ziffer.  \n(Anm.: Abs. 3 aufgehoben)  \n(4) Weiter.',
    );
  });

  it('carries the labels and unescaped ordinals into content[] as well', async () => {
    for (const [html, expected] of [
      [ABSATZ_LISTS_HTML, '\n(1a) Für die nicht von Abs. 1'],
      [ORDINALS_HTML, 'tritt mit 1. Oktober 2026 in Kraft'],
    ] as const) {
      fetchDocumentContent.mockResolvedValue({ text: html, byteSize: 1, url: 'https://x' });
      const result = await runToolContract(risGetDocument, {
        document_number: 'NOR40262455',
        application: 'BrKons',
      });
      const text = (result.structuredContent as { text: string }).text;
      expect(text).toContain(expected);
      expect(contentText(result)).toContain(text);
      expect(contentText(result)).not.toMatch(ORDINAL_BEFORE_LABEL);
    }
  });

  it('keeps html and xml byte-identical for a list-bearing document', async () => {
    for (const format of ['html', 'xml'] as const) {
      const { result } = await callTool(ABSATZ_LISTS_HTML, { format });
      expect(result.text).toBe(ABSATZ_LISTS_HTML);
    }
  });

  it('still drops the screen-reader twins inside list items', async () => {
    const { result } = await callTool(ABSATZ_LISTS_HTML, {});
    const text = result.text as string;
    expect(text).not.toContain('Absatz eins');
    expect(text).not.toContain('Ziffer eins');
    expect(text).toContain('MedienG, BGBl. Nr. 314/1981');
    expect(text).not.toContain('Bundesgesetzblatt Nr. 314 aus 1981');
  });

  it('leaves the §/Artikel/Anlage section names of list-bearing documents unchanged', async () => {
    const names = async (html: string) => {
      const { result } = await callTool(html, {});
      return segmentDocument(result.text as string).map((section) => section.name);
    };
    expect(await names(ABSATZ_LISTS_HTML)).toEqual(['Präambel', '§ 9']);
    expect(await names(ORDINALS_HTML)).toEqual([]);
    expect(await names(ARTIKEL_SECTIONS_HTML)).toEqual(['Artikel 1', 'Artikel 2', 'Artikel 3']);
  });

  // byte_size and every outline entry's size are measured on the text the caller receives.
  it('sizes byte_size and outline entries from the rendered labels', async () => {
    const block = ABSATZ_LISTS_HTML.slice(
      ABSATZ_LISTS_HTML.indexOf('<ol class="wai-absatz-list">'),
      ABSATZ_LISTS_HTML.lastIndexOf('</ol>') + '</ol>'.length,
    );
    const html = Array.from({ length: 12 }, (_, i) => `<h2>Artikel ${i + 1}</h2>${block}`).join('');

    const { result: outline } = await callTool(html, {});
    expect(outline.kind).toBe('outline');
    const entry = outline.sections?.find((section) => section.name === 'Artikel 3');
    const { result: picked } = await callTool(html, { sections: ['Artikel 3'] });
    const text = picked.text as string;

    expect(text).toContain('\n(1a) Für die nicht von Abs. 1');
    expect(text).not.toMatch(ORDINAL_BEFORE_LABEL);
    expect(entry?.bytes).toBe(new TextEncoder().encode(text).length);
    expect(picked.byte_size).toBe(new TextEncoder().encode(text).length);
  });
});

describe('risGetDocument — ordinal escapes in markdown (#60)', () => {
  // node-html-markdown escapes every "N. " in a text node, not just one that starts a line, so
  // quoted dates and enumerations carried a stray backslash: "mit 1\. Oktober 2026".
  it('leaves no backslash in an ordinal that does not start a line', async () => {
    const { result } = await callTool(ORDINALS_HTML, {});
    const text = result.text as string;

    expect(text).toContain('Ausgegeben am 30. September 2026');
    expect(text).toContain(
      'tritt mit 1. Oktober 2026 in Kraft und mit Ablauf des 30. November 2026 außer Kraft',
    );
    expect(text).toContain('vor dem 1. Dezember 2026 entsteht');
    // A text node that opens behind a heading marker or a table-cell boundary.
    expect(text).toContain('\n# 82. Bundesgesetz, mit dem das Bundesgesetz');
    expect(text).toContain('| 82. Bundesgesetz:');
    expect(text).toContain('S. 99. BR: AB 11867');
    expect(text).not.toMatch(/\d\\\./u);
  });

  it('leaves no backslash in an ordinal behind an inline element', async () => {
    const { result } = await callTool(
      '<p>Kundgemacht in <span class="Fett">BGBl. I Nr. 82/2026</span> 1. Oktober 2026</p>',
      {},
    );
    expect(result.text).toBe('Kundgemacht in BGBl. I Nr. 82/2026 1. Oktober 2026');
  });

  // A "N. " that does start an output line would read as a list item, so it keeps its escape.
  it('keeps the escape on an ordinal that starts a line', async () => {
    const { result } = await callTool(
      '<p class="ErlText AlignLeft"><span>30. Juli 2026</span></p>',
      {},
    );
    expect(result.text).toBe('30\\. Juli 2026');
  });

  it('escapes only the line-start ordinal in a document holding both', async () => {
    const { result } = await callTool(
      '<p class="ErlText AlignLeft">Am 8. Juli 2026 beschloss der Nationalrat</p><p class="ErlText AlignLeft"><span>30. Juli 2026</span></p>',
      {},
    );
    expect(result.text).toBe('Am 8. Juli 2026 beschloss der Nationalrat\n\n30\\. Juli 2026');
  });

  it('leaves the other escapes and every backslash from the source as they were', async () => {
    const { result } = await callTool(
      '<p>- Strich</p><p>+ Plus</p><p># Raute</p><p>&gt; Zitat</p><p>= Gleich</p><p>Pfad 1\\. Teil</p><pre>1\\. roh</pre><p>Code <code>2\\. x</code> Ende</p>',
      {},
    );
    expect(result.text).toBe(
      '\\- Strich\n\n\\+ Plus\n\n\\# Raute\n\n\\> Zitat\n\n\\= Gleich\n\nPfad 1\\\\. Teil\n\n1\\. roh\n\nCode `2\\. x` Ende',
    );
  });

  // Decoded text never holds a lone surrogate; one passed in anyway is read as decoding would
  // read it (U+FFFD), never as an escape the converter inserted.
  it('treats a lone surrogate in the input as text, not as an inserted escape', async () => {
    const { result } = await callTool('<p>1\uD800. Oktober</p>', {});
    expect(result.text).toBe('1�. Oktober');
  });

  // U+10000–U+103FF encode with U+D800 as their high surrogate; the escape mark is a lone one.
  it('keeps a character whose high surrogate is U+D800 intact, mid-line and at a line start', async () => {
    for (const [html, expected] of [
      ['<p>1\u{10330} x and 2\u{10000}. y</p>', '1\u{10330} x and 2\u{10000}. y'],
      ['<p>x<br>1\u{10000} b</p>', 'x  \n1\u{10000} b'],
    ] as const) {
      const { result } = await callTool(html, {});
      expect(result.text).toBe(expected);
      expect((result.text as string).isWellFormed()).toBe(true);
    }
  });

  // Behind a blockquote or list marker, CommonMark still reads `N. ` as a list item.
  it('keeps the escape on an ordinal behind a blockquote or list marker', async () => {
    for (const [html, expected] of [
      ['<ul><li>1. foo</li></ul>', '* 1\\. foo'],
      ['<ol><li>1. foo</li></ol>', '1. 1\\. foo'],
      ['<blockquote><p>1. foo</p></blockquote>', '> 1\\. foo'],
      [
        '<ol class="wai-list"><li><div class="SymE1"><div>3.</div></div><div class="content"><div>1. Jänner 2027</div></div></li></ol>',
        '3. 1\\. Jänner 2027',
      ],
    ] as const) {
      const { result } = await callTool(html, {});
      expect(result.text).toBe(expected);
    }
  });

  it('leaves an ordinal behind a heading marker or a litera label unescaped', async () => {
    const { result } = await callTool(
      '<h2>1. Abschnitt</h2><ol class="wai-list"><li><div class="SymE2"><div>a)</div></div><div class="content"><div>1. Jänner 2027</div></div></li></ol>',
      {},
    );
    expect(result.text).toBe('## 1. Abschnitt\n\na) 1. Jänner 2027');
  });
});

describe('risGetDocument — format_unavailable degradation (notice, not error)', () => {
  // markdown reads the PDF's text (#97); html and xml have no rendition to return.
  it.each(['html', 'xml'] as const)(
    'surfaces authentic_pdf_url and a notice for an authentic_pdf_only application (%s)',
    async (format) => {
      const ctx = createMockContext({ errors: risGetDocument.errors });
      const input = risGetDocument.input.parse({
        document_number: 'BVB_BU_JE_20260703_9',
        application: 'Bvb',
        format,
      });
      const result = await risGetDocument.handler(input, ctx);
      expect(result.text).toBeUndefined();
      expect(result.content_urls).toEqual({});
      expect(result.authentic_pdf_url).toBe(
        'https://ogd.ris.bka.gv.at/Dokumente/Bvb/BVB_BU_JE_20260703_9/BVB_BU_JE_20260703_9.pdfsig',
      );
      const notice = getEnrichment(ctx).notice as string;
      expect(notice).toContain('Bvb publishes only the signed authentic PDF');
      expect(notice).toContain(result.authentic_pdf_url as string);
      expect(notice).toContain('format: markdown returns the text extracted from it');
      expect(fetchDocumentContent).not.toHaveBeenCalled();
      expect(fetchDocumentBytes).not.toHaveBeenCalled();
    },
  );

  it('surfaces content_urls.pdf and a notice for a pdf_only application', async () => {
    const ctx = createMockContext({ errors: risGetDocument.errors });
    const input = risGetDocument.input.parse({
      document_number: 'UPTS_2026_1',
      application: 'Upts',
      format: 'html',
    });
    const result = await risGetDocument.handler(input, ctx);
    expect(result.text).toBeUndefined();
    expect(result.content_urls.pdf).toBe(
      'https://ogd.ris.bka.gv.at/Dokumente/Upts/UPTS_2026_1/UPTS_2026_1.pdf',
    );
    expect(result.authentic_pdf_url).toBeUndefined();
    const notice = getEnrichment(ctx).notice as string;
    expect(notice).toContain('Upts publishes a PDF only');
    expect(notice).toContain(result.content_urls.pdf as string);
    expect(notice).toContain('format: markdown returns the text extracted from it');
    expect(fetchDocumentContent).not.toHaveBeenCalled();
    expect(fetchDocumentBytes).not.toHaveBeenCalled();
  });

  // A sections:[…] selector sent with a format_unavailable result is reported as ignored.
  it('says a sections:[…] selector was ignored on a pdf_only application’s html request', async () => {
    const ctx = createMockContext({ errors: risGetDocument.errors });
    const input = risGetDocument.input.parse({
      document_number: 'UPTS_2026_1',
      application: 'Upts',
      format: 'html',
      sections: ['Part 2 of 3'],
    });
    const result = await risGetDocument.handler(input, ctx);
    expect(result.text).toBeUndefined();
    const notice = getEnrichment(ctx).notice as string;
    expect(notice.startsWith('sections:[…] was ignored')).toBe(true);
    expect(notice).toContain('"Part 2 of 3"');
    expect(notice).toContain('Upts publishes a PDF only');
  });

  it.each(['markdown', 'xml'] as const)(
    'surfaces no content URLs and the ÖNB guidance for a metadata-only application (%s)',
    async (format) => {
      const ctx = createMockContext({ errors: risGetDocument.errors });
      const input = risGetDocument.input.parse({
        document_number: 'NOR12345',
        application: 'BgblAlt',
        format,
      });
      const result = await risGetDocument.handler(input, ctx);
      expect(result.text).toBeUndefined();
      expect(result.content_urls).toEqual({});
      expect(result.authentic_pdf_url).toBeUndefined();
      expect(result.binding_status).toBe('historical_record');
      const notice = getEnrichment(ctx).notice as string;
      expect(notice).toContain('metadata-only');
      expect(notice).toContain('ris_search_gazette');
      expect(buildDocumentContentUrl).not.toHaveBeenCalled();
      expect(fetchDocumentContent).not.toHaveBeenCalled();
      expect(fetchDocumentBytes).not.toHaveBeenCalled();
    },
  );
});

/** Every image source a CommonMark parse of `markdown` finds, in document order. */
function imageSources(markdown: string): string[] {
  return new MarkdownIt('default', { html: true })
    .parse(markdown, {})
    .flatMap((token) =>
      (token.children ?? []).flatMap((child) =>
        child.type === 'image' ? [String(child.attrGet('src') ?? '')] : [],
      ),
    );
}

// RIS writes image sources root-relative (`/Dokumente/…`), which only resolve against the host
// the rendition came from. markdown resolves each against the rendition's URL (#91); html and
// xml stay exactly as published.
describe('risGetDocument — image references in markdown (#91)', () => {
  /** A real Avsv announcement: header text, then two scanned pages as images. */
  const IMAGES_HTML = fixture('document-avsv-images.html');
  const AVSV = { application: 'Avsv', document_number: 'AVSV_2026_0062' } as const;
  const AVSV_FOLDER = 'https://ogd.ris.bka.gv.at/Dokumente/Avsv/AVSV_2026_0062';

  it('resolves a main document’s root-relative images against its rendition URL, on both surfaces', async () => {
    serveRendition(IMAGES_HTML);
    const result = await runToolContract(risGetDocument, AVSV);
    expect(result.isError).not.toBe(true);
    const sc = result.structuredContent as { notice?: string; text: string; text_source: string };
    const expected = [`${AVSV_FOLDER}/image001.jpg`, `${AVSV_FOLDER}/image002.jpg`];

    expect(sc.text).toContain(`![2\\*Converted](<${AVSV_FOLDER}/image001.jpg>)`);
    expect(sc.text).not.toContain('](/Dokumente');
    expect(imageSources(sc.text)).toEqual(expected);
    expect(imageSources(contentText(result))).toEqual(expected);
    // Its text stays, and a rendition carrying text never reads its PDF or gains a notice.
    expect(sc.text).toContain(
      'Amtliche Verlautbarung der österreichischen Sozialversicherung im Internet',
    );
    expect(sc.text_source).toBe('html');
    expect(sc.notice).toBeUndefined();
    expect(fetchDocumentBytes).not.toHaveBeenCalled();
  });

  it('resolves against the content host when the document_url arrived on www.', async () => {
    serveRendition(IMAGES_HTML);
    const result = await runToolContract(risGetDocument, {
      document_url: 'https://www.ris.bka.gv.at/Dokumente/Avsv/AVSV_2026_0062/AVSV_2026_0062.html',
    });
    const { text } = result.structuredContent as { text: string };

    expect(imageSources(text)).toEqual([
      `${AVSV_FOLDER}/image001.jpg`,
      `${AVSV_FOLDER}/image002.jpg`,
    ]);
  });

  it('resolves an image in a table cell, inside a link, and in a nested list item', async () => {
    const folder = 'https://ogd.ris.bka.gv.at/Dokumente/Begut/BEGUT_X';
    serveRendition(
      [
        '<table><tr><td><img src="/Dokumente/a.gif" alt="A"></td></tr></table>',
        '<p><a href="https://example.org/x"><img src="b.gif" alt="B"></a></p>',
        '<ol><li><p>Text</p><ol><li><img src="../c.gif" title="C"></li></ol></li></ol>',
        '<p><img src="data:image/gif;base64,R0lGOD"><img alt="no source"></p>',
      ].join(''),
    );
    const result = await runToolContract(risGetDocument, {
      document_url: `${folder}/BEGUT_X.html`,
    });
    const { text } = result.structuredContent as { text: string };
    const expected = [
      'https://ogd.ris.bka.gv.at/Dokumente/a.gif',
      `${folder}/b.gif`,
      'https://ogd.ris.bka.gv.at/Dokumente/Begut/c.gif',
    ];

    expect(imageSources(text)).toEqual(expected);
    expect(imageSources(contentText(result))).toEqual(expected);
    expect(linkDestinations(text)).toEqual(['https://example.org/x']);
    // A data: image and an image with no source are dropped, as the converter always has.
    expect(text).not.toContain('data:');
    expect(text).not.toContain('no source');
  });

  it.each(['html', 'xml'] as const)(
    'returns the %s rendition byte-identical, its relative image paths intact',
    async (format) => {
      const { result } = await callTool(IMAGES_HTML, { ...AVSV, format });

      expect(result.text).toBe(IMAGES_HTML);
      expect(fetchDocumentBytes).not.toHaveBeenCalled();
    },
  );
});

// RIS publishes some documents only as a PDF — Mrp and Upts plainly, Bvb, GrA, and KmGer as
// the signed PDF, and one draft companion in eight with no html twin. markdown reads the PDF's
// text layer for them (#97); html and xml still have nothing to return.
describe('risGetDocument — PDF text (#97)', () => {
  /** A real three-page Begut companion PDF (COO_2026_100_2_1612856) with a text layer. */
  const TEXT_LAYER_PDF = new Uint8Array(
    readFileSync(
      new URL('../fixtures/ris/document-begut-companion-text-layer.pdf', import.meta.url),
    ),
  );
  /** A two-page PDF of vector drawing only — no text layer to extract. */
  const NO_TEXT_PDF = new Uint8Array(
    readFileSync(new URL('../fixtures/ris/document-no-text-layer.pdf', import.meta.url)),
  );
  const MRP = { application: 'Mrp', document_number: 'MRP_20261021_67' } as const;
  const MRP_PDF = 'https://ogd.ris.bka.gv.at/Dokumente/Mrp/MRP_20261021_67/MRP_20261021_67.pdf';
  const KMGER = 'KMGER_LVWGTI_20260807_LVwG_102_123_2026';
  const KMGER_PDFSIG = `https://ogd.ris.bka.gv.at/Dokumente/KmGer/${KMGER}/${KMGER}.pdfsig`;
  const SIXTEEN_MIB = 16 * 1024 * 1024;
  const COMMONMARK = new MarkdownIt('default', { html: true });
  const realService = new RisService('test-agent/0.0.0');

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  /** Serve `pdf` for every PDF fetch — a fresh copy each time, since extraction detaches it. */
  function servePdf(pdf: Uint8Array): void {
    fetchDocumentBytes.mockImplementation((url: string) =>
      Promise.resolve({ bytes: new Uint8Array(pdf), url }),
    );
  }

  /** Send the PDF fetch through the real service over `fetchMock`: ceiling, deadline, retry. */
  function overNetwork(fetchMock: ReturnType<typeof vi.fn>): void {
    vi.stubGlobal('fetch', fetchMock);
    fetchDocumentBytes.mockImplementation((...args: Parameters<RisService['fetchDocumentBytes']>) =>
      realService.fetchDocumentBytes(...args),
    );
  }

  /** A fetch that never answers and rejects once its signal aborts. */
  function hangingFetch(): ReturnType<typeof vi.fn> {
    return vi.fn(
      (_url: unknown, init: { signal?: AbortSignal }) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            reject(init.signal?.reason as Error);
          });
        }),
    );
  }

  /** The page text extraction yields for `pdf`, joined under the page lines the tool emits. */
  async function pageMarkedText(pdf: Uint8Array): Promise<string> {
    const { text } = await pdfParser.extractText(new Uint8Array(pdf));
    const pages = text as string[];
    return pages
      .map((page, i) => `--- Page ${i + 1} of ${pages.length} ---\n${page.trim()}`)
      .join('\n\n');
  }

  /** The literal of every fenced code block in `markdown`, as a CommonMark reader takes it. */
  function fencedBlocks(markdown: string): string[] {
    return COMMONMARK.parse(markdown, {}).flatMap((token) =>
      token.type === 'fence' ? [token.content] : [],
    );
  }

  /** The structuredContent of a successful contract run, with the fields the PDF arm sets. */
  function record(result: ToolResult) {
    expect(result.isError).not.toBe(true);
    return result.structuredContent as {
      authentic_pdf_url?: string;
      binding_status: string;
      byte_size?: number;
      content_urls: Record<string, string>;
      kind: string;
      notice?: string;
      sections?: { bytes: number; name: string }[];
      text?: string;
      text_source?: string;
    };
  }

  it('returns a PDF-only document’s page-marked text, fenced in content[], with its provenance', async () => {
    servePdf(TEXT_LAYER_PDF);
    const expected = await pageMarkedText(TEXT_LAYER_PDF);
    const result = await runToolContract(risGetDocument, MRP);
    const sc = record(result);

    expect(sc).toMatchObject({
      binding_status: 'preparatory',
      byte_size: new TextEncoder().encode(expected).length,
      content_urls: { pdf: MRP_PDF },
      kind: 'full',
      text: expected,
      text_source: 'pdf',
    });
    expect(sc.text?.startsWith('--- Page 1 of 3 ---\n1 von 3\nTextgegenüberstellung\n')).toBe(true);
    expect(sc.text).toContain('\n\n--- Page 2 of 3 ---\n2 von 3\n');
    expect(sc.text).toContain('\n\n--- Page 3 of 3 ---\n3 von 3\n');
    expect(sc.notice).toContain('Text extracted from the PDF');
    expect(sc.notice).toContain(MRP_PDF);
    expect(fetchDocumentBytes).toHaveBeenCalledTimes(1);
    expect(fetchDocumentBytes).toHaveBeenCalledWith(MRP_PDF, expect.anything(), {
      deadlineMs: expect.any(Number),
      maxBytes: SIXTEEN_MIB,
    });
    expect(fetchDocumentContent).not.toHaveBeenCalled();

    // content[]: the text reads back from one fenced block, byte for byte, and the notice reads
    // back from the trailer — PDF text is not Markdown, so nothing in it renders live.
    const content = contentText(result);
    expect(fencedBlocks(content)).toEqual([`${expected}\n`]);
    expect(readCommonMark(content)).toContain(sc.notice as string);
    expect(content).toContain('**Text source:** pdf');
  });

  it('reads the signed PDF of an authentic-PDF-only application and names it the binding artifact', async () => {
    servePdf(TEXT_LAYER_PDF);
    const result = await runToolContract(risGetDocument, {
      application: 'KmGer',
      document_number: KMGER,
    });
    const sc = record(result);

    expect(fetchDocumentBytes).toHaveBeenCalledWith(KMGER_PDFSIG, expect.anything(), {
      deadlineMs: expect.any(Number),
      maxBytes: SIXTEEN_MIB,
    });
    expect(sc).toMatchObject({
      authentic_pdf_url: KMGER_PDFSIG,
      binding_status: 'authentic',
      content_urls: {},
      kind: 'full',
      text_source: 'pdf',
    });
    expect(sc.notice).toContain(`authentic_pdf_url (${KMGER_PDFSIG})`);
    expect(sc.notice).toContain('legally binding');
  });

  it('fences PDF text that carries backtick runs and Markdown syntax so it reads back verbatim', async () => {
    servePdf(TEXT_LAYER_PDF);
    const page = ['# Kopf', '1. Absatz eins', '- Punkt', '```', '``````', '~~~', '> Zitat'].join(
      '\n',
    );
    vi.spyOn(pdfParser, 'extractText').mockResolvedValue({ totalPages: 1, text: [page] });
    const result = await runToolContract(risGetDocument, MRP);
    const sc = record(result);

    expect(sc.text).toBe(`--- Page 1 of 1 ---\n${page}`);
    expect(fencedBlocks(contentText(result))).toEqual([`${sc.text}\n`]);
  });

  it('outlines a long PDF text into Part n of N windows that rejoin to the whole text', async () => {
    servePdf(TEXT_LAYER_PDF);
    const pages = Array.from({ length: 30 }, (_, p) =>
      Array.from(
        { length: 30 },
        (_, l) =>
          `Seite ${p + 1} Zeile ${l + 1}: Der Senat hat erwogen, dass die Beschwerde unbegründet ist.`,
      ).join('\n'),
    );
    const whole = pages.map((page, i) => `--- Page ${i + 1} of 30 ---\n${page}`).join('\n\n');
    vi.spyOn(pdfParser, 'extractText').mockResolvedValue({ totalPages: 30, text: pages });

    const outline = record(await runToolContract(risGetDocument, MRP));
    expect(outline).toMatchObject({
      byte_size: new TextEncoder().encode(whole).length,
      kind: 'outline',
      text_source: 'pdf',
      truncated: true,
    });
    const names = outline.sections?.map((section) => section.name) ?? [];
    expect(names.length).toBeGreaterThanOrEqual(2);
    expect(names).toEqual(names.map((_, i) => `Part ${i + 1} of ${names.length}`));
    // The provenance and the outline guidance share the one notice field.
    expect(outline.notice).toContain('Text extracted from the PDF');
    expect(outline.notice).toContain('Document too large to return in full');

    const windows: string[] = [];
    for (const name of names) {
      const window = record(await runToolContract(risGetDocument, { ...MRP, sections: [name] }));
      expect(window).toMatchObject({ kind: 'full', text_source: 'pdf' });
      expect(window.notice).toContain('Text extracted from the PDF');
      windows.push(window.text as string);
    }
    expect(windows.join('')).toBe(whole);
  });

  // PDF text is plain text, so a line opening with `#` is no heading there and an oversized one
  // keeps its windows (#117).
  it('windows a long PDF text whose lines open with #, never outlining it by them', async () => {
    servePdf(TEXT_LAYER_PDF);
    const pages = Array.from({ length: 30 }, (_, p) =>
      [
        `# Seite ${p + 1}`,
        ...Array.from(
          { length: 30 },
          () => 'Der Senat hat erwogen, dass die Beschwerde unbegründet ist.',
        ),
      ].join('\n'),
    );
    vi.spyOn(pdfParser, 'extractText').mockResolvedValue({ totalPages: 30, text: pages });

    const outline = record(await runToolContract(risGetDocument, MRP));
    expect(outline.kind).toBe('outline');
    const names = outline.sections?.map((section) => section.name) ?? [];
    expect(names.length).toBeGreaterThanOrEqual(2);
    expect(names).toEqual(names.map((_, i) => `Part ${i + 1} of ${names.length}`));
  });

  it('reads a companion filed as a PDF only when its html rendition 404s', async () => {
    const folder = 'https://ogd.ris.bka.gv.at/Dokumente/Begut/BEGUT_COO_2026_100_2_1612831';
    fetchDocumentContent.mockRejectedValue(
      notFound('RIS content host returned 404.', { url: 'https://x' }),
    );
    servePdf(TEXT_LAYER_PDF);
    const result = await runToolContract(risGetDocument, {
      document_url: `${folder}/COO_2026_100_2_1612856.pdf`,
    });
    const sc = record(result);

    expect(fetchDocumentContent).toHaveBeenCalledWith(
      `${folder}/COO_2026_100_2_1612856.html`,
      expect.anything(),
    );
    expect(fetchDocumentBytes).toHaveBeenCalledWith(
      `${folder}/COO_2026_100_2_1612856.pdf`,
      expect.anything(),
      { deadlineMs: expect.any(Number), maxBytes: SIXTEEN_MIB },
    );
    expect(sc).toMatchObject({
      kind: 'full',
      text: await pageMarkedText(TEXT_LAYER_PDF),
      text_source: 'pdf',
    });
    expect(sc.notice).toContain('companion document has no html rendition');
    expect(sc.notice).toContain(`${folder}/COO_2026_100_2_1612856.pdf`);
  });

  it('keeps a full-text rendition on its one html fetch, with text_source html and no PDF read', async () => {
    const { result } = await callTool(SR_ONLY_HTML, {});

    expect(result.text_source).toBe('html');
    expect(fetchDocumentContent).toHaveBeenCalledTimes(1);
    expect(fetchDocumentBytes).not.toHaveBeenCalled();
  });

  it('answers an unknown document number on a PDF-only application with document_not_found', async () => {
    fetchDocumentBytes.mockRejectedValue(
      notFound('RIS content host returned 404.', { url: MRP_PDF }),
    );
    const err = await contractError(risGetDocument, {
      application: 'Mrp',
      document_number: 'MRP_20991231_1',
    });

    expect(err.code).toBe(JsonRpcErrorCode.NotFound);
    expect(err.data).toMatchObject({ reason: 'document_not_found' });
    expect(err.data?.recovery).toMatchObject({
      hint: expect.stringContaining('ris_lookup_citation'),
    });
  });

  describe('degrades to the format_unavailable notice, never to empty text', () => {
    /** Assert the degraded success: no text on either surface, the notice naming `reason`. */
    function expectDegraded(result: ToolResult, reason: string): string {
      const sc = record(result);
      expect(sc).toMatchObject({ content_urls: { pdf: MRP_PDF }, kind: 'full' });
      expect(sc.text).toBeUndefined();
      expect(sc.text_source).toBeUndefined();
      expect(sc.notice).toContain(
        `Mrp publishes a PDF only — no markdown rendition exists. Fetch the PDF from content_urls.pdf (${MRP_PDF}).`,
      );
      expect(sc.notice).toContain(reason);
      expect(fencedBlocks(contentText(result))).toEqual([]);
      return sc.notice as string;
    }

    it('for a PDF with no text layer on any page', async () => {
      servePdf(NO_TEXT_PDF);
      expectDegraded(
        await runToolContract(risGetDocument, MRP),
        'none of its 2 pages carries a text layer',
      );
    });

    it('for bytes that are not a readable PDF', async () => {
      servePdf(new TextEncoder().encode('<html><body>Not a PDF</body></html>'));
      expectDegraded(await runToolContract(risGetDocument, MRP), 'could not be read as a PDF');
    });

    it('for a PDF over the 16 MiB ceiling, without reading past it', async () => {
      let pulled = 0;
      const fetchMock = vi.fn(() => {
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            pulled += 1;
            controller.enqueue(new Uint8Array(1024 * 1024));
          },
        });
        return Promise.resolve(new Response(body, { status: 200 }));
      });
      overNetwork(fetchMock);
      const spy = vi.spyOn(pdfParser, 'extractText');

      expectDegraded(
        await runToolContract(risGetDocument, MRP),
        `over the ${SIXTEEN_MIB}-byte ceiling`,
      );
      expect(pulled).toBeLessThan(24);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(spy).not.toHaveBeenCalled();
    });

    it('for a PDF fetch that runs out of time, inside the call’s one deadline', async () => {
      const fetchMock = hangingFetch();
      overNetwork(fetchMock);
      vi.useFakeTimers();
      const t0 = Date.now();
      let settledAt = 0;
      const pending = runToolContract(risGetDocument, MRP).then((result) => {
        settledAt = Date.now();
        return result;
      });
      await vi.advanceTimersByTimeAsync(120_000);

      expectDegraded(await pending, 'within this call’s time budget');
      // Both attempts and the backoff fit inside the budget, ahead of the extraction headroom.
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(settledAt - t0).toBeLessThanOrEqual(38_000);
    });

    it('for a content host answering 5xx on both attempts', async () => {
      const fetchMock = vi.fn(() =>
        Promise.resolve(new Response('<html>Service Unavailable</html>', { status: 503 })),
      );
      overNetwork(fetchMock);
      vi.useFakeTimers();
      const pending = runToolContract(risGetDocument, MRP);
      await vi.advanceTimersByTimeAsync(60_000);

      expectDegraded(await pending, 'the content host failed to return it');
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    // The service follows a redirect loop once and does not retry it; the notice says so.
    it('for a content host answering the PDF with a redirect loop', async () => {
      const fetchMock = vi.fn((target: unknown) =>
        Promise.resolve(new Response(null, { status: 302, headers: { Location: String(target) } })),
      );
      overNetwork(fetchMock);
      vi.useFakeTimers();
      const pending = runToolContract(risGetDocument, MRP);
      await vi.advanceTimersByTimeAsync(60_000);

      const notice = expectDegraded(await pending, 'so retrying will not help');
      expect(notice).not.toContain('retry after a short delay');
      expect(fetchMock).toHaveBeenCalledTimes(128);
    });

    it('for a content host answering 429 on every attempt', async () => {
      const fetchMock = vi.fn(() =>
        Promise.resolve(new Response('Too Many Requests', { status: 429 })),
      );
      overNetwork(fetchMock);
      vi.useFakeTimers();
      const pending = runToolContract(risGetDocument, MRP);
      await vi.advanceTimersByTimeAsync(60_000);

      expectDegraded(await pending, 'the content host is limiting requests');
    });

    it('honors the content host wait in a PDF notice', async () => {
      overNetwork(
        vi.fn(async () => new Response(null, { status: 429, headers: { 'Retry-After': '120' } })),
      );
      const notice = expectDegraded(
        await runToolContract(risGetDocument, MRP),
        'Honor Retry-After (120 s)',
      );
      expect(notice).not.toContain('requests..');
    });

    it('for a content host refusing the PDF with a 4xx other than 404', async () => {
      const fetchMock = vi.fn(() => Promise.resolve(new Response('Forbidden', { status: 403 })));
      overNetwork(fetchMock);
      vi.useFakeTimers();
      const pending = runToolContract(risGetDocument, MRP);
      await vi.advanceTimersByTimeAsync(60_000);

      expectDegraded(await pending, 'the content host answered HTTP 403');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    // A content host that challenges automated clients degrades a PDF-only markdown read to the
    // notice, never to an error.
    it('for a content host answering with a bot-check page, without retrying it', async () => {
      const page = fixture('error-503-security-check.html');
      const fetchMock = vi.fn(() =>
        Promise.resolve(
          new Response(page, { headers: { 'content-type': 'text/html' }, status: 503 }),
        ),
      );
      overNetwork(fetchMock);
      vi.useFakeTimers();
      const pending = runToolContract(risGetDocument, MRP);
      await vi.advanceTimersByTimeAsync(60_000);

      const notice = expectDegraded(await pending, 'the content host refused automated access');
      expect(notice).toContain('bot-check page');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('and says a sections:[…] selector was ignored', async () => {
      servePdf(NO_TEXT_PDF);
      const notice = expectDegraded(
        await runToolContract(risGetDocument, { ...MRP, sections: ['Part 2 of 3'] }),
        'none of its 2 pages carries a text layer',
      );
      expect(notice.startsWith('sections:[…] was ignored')).toBe(true);
      expect(notice).toContain('"Part 2 of 3"');
    });

    it('when a companion’s html 404 arrives too late to leave time for its PDF', async () => {
      vi.useFakeTimers();
      fetchDocumentContent.mockImplementation(
        () =>
          new Promise((_resolve, reject) => {
            setTimeout(() => {
              reject(notFound('RIS content host returned 404.', { url: 'https://x' }));
            }, 40_000);
          }),
      );
      servePdf(TEXT_LAYER_PDF);
      const pending = runToolContract(risGetDocument, {
        document_url:
          'https://ogd.ris.bka.gv.at/Dokumente/Begut/BEGUT_COO_2026_100_2_1612831/COO_2026_100_2_1612856.html',
      });
      await vi.advanceTimersByTimeAsync(60_000);
      const sc = record(await pending);

      expect(fetchDocumentBytes).not.toHaveBeenCalled();
      expect(sc.text).toBeUndefined();
      expect(sc.notice).toContain('companion document has no html rendition');
      expect(sc.notice).toContain('within this call’s time budget');
    });
  });

  // Many draft companions are filed as one picture per PDF page: their markdown is image
  // references and nothing else, so their text — where there is any — is in the PDF (#91).
  describe('an image-only html rendition (#91)', () => {
    /** A real RegV annex: fifteen page images, no text; its PDF is a scan with no text layer. */
    const IMAGE_ONLY_HTML = fixture('document-regv-image-only-companion.html');
    const FOLDER =
      'https://ogd.ris.bka.gv.at/Dokumente/RegV/REGV_662F23A5_A6D4_44F4_8120_16B96A5B9BD0';
    const STEM = 'Anlagen_0007_78FCBB51_6585_4A5C_B208_F957ACBA9490';
    const ANNEX = { document_url: `${FOLDER}/${STEM}.html` } as const;
    const ANNEX_PDF = `${FOLDER}/${STEM}.pdf`;
    const PAGE_IMAGES = Array.from(
      { length: 15 },
      (_, i) =>
        `${FOLDER}/Temp60943112-08d8-4f83-a9f6-5becd01a4391.${String(i + 1).padStart(4, '0')}.gif`,
    );

    /** Assert the content[] trailer reads back as one block quote holding `notice` verbatim. */
    function expectTrailer(result: ToolResult, notice: string): void {
      expect(result.content).toHaveLength(2);
      const trailer = result.content[1];
      if (trailer?.type !== 'text') throw new Error('expected a text trailer in content[]');
      expect(readCommonMark(trailer.text)).toBe(
        ['⟨blockquote_open⟩', notice, '⟨blockquote_close⟩'].join('\n\n'),
      );
    }

    it('reads its PDF’s text instead, naming the PDF and the page images it replaces', async () => {
      serveRendition(IMAGE_ONLY_HTML);
      servePdf(TEXT_LAYER_PDF);
      const result = await runToolContract(risGetDocument, ANNEX);
      const sc = record(result);
      const expected = await pageMarkedText(TEXT_LAYER_PDF);

      expect(fetchDocumentContent).toHaveBeenCalledWith(
        `${FOLDER}/${STEM}.html`,
        expect.anything(),
      );
      expect(fetchDocumentBytes).toHaveBeenCalledWith(ANNEX_PDF, expect.anything(), {
        deadlineMs: expect.any(Number),
        maxBytes: SIXTEEN_MIB,
      });
      expect(sc).toMatchObject({
        byte_size: new TextEncoder().encode(expected).length,
        kind: 'full',
        text: expected,
        text_source: 'pdf',
      });
      expect(sc.notice).toContain('carries only 15 page images and no text');
      expect(sc.notice).toContain(`content_urls.pdf (${ANNEX_PDF})`);
      expect(sc.notice).toContain('"--- Page N of M ---"');
      // content[]: the PDF text fenced verbatim, no image left, the notice in the trailer.
      expect(fencedBlocks(contentText(result))).toEqual([`${expected}\n`]);
      expect(imageSources(contentText(result))).toEqual([]);
      expectTrailer(result, sc.notice as string);
    });

    it('keeps its absolute image URLs and says why when its PDF has no text', async () => {
      serveRendition(IMAGE_ONLY_HTML);
      servePdf(NO_TEXT_PDF);
      const result = await runToolContract(risGetDocument, ANNEX);
      const sc = record(result);

      expect(sc).toMatchObject({ kind: 'full', text_source: 'html' });
      expect(imageSources(sc.text as string)).toEqual(PAGE_IMAGES);
      expect(sc.notice).toContain('carries only 15 page images and no extractable text');
      expect(sc.notice).toContain(`content_urls.pdf (${ANNEX_PDF})`);
      expect(sc.notice).toContain('none of its 2 pages carries a text layer');
      expect(imageSources(contentText(result))).toEqual(PAGE_IMAGES);
      expectTrailer(result, sc.notice as string);
    });

    it('counts a single page image in the singular', async () => {
      serveRendition('<div><p><img src="/Dokumente/RegV/R/Temp.0001.gif" alt="" /></p></div>');
      servePdf(NO_TEXT_PDF);
      const sc = record(await runToolContract(risGetDocument, ANNEX));

      expect(sc.notice).toContain('carries only 1 page image and no extractable text');
    });

    it('keeps its absolute image URLs when its PDF 404s, since its html rendition exists', async () => {
      serveRendition(IMAGE_ONLY_HTML);
      fetchDocumentBytes.mockRejectedValue(
        notFound('RIS content host returned 404.', { url: ANNEX_PDF }),
      );
      const result = await runToolContract(risGetDocument, ANNEX);
      const sc = record(result);

      expect(sc).toMatchObject({ kind: 'full', text_source: 'html' });
      expect(imageSources(sc.text as string)).toEqual(PAGE_IMAGES);
      expect(sc.notice).toContain('carries only 15 page images and no extractable text');
      expect(sc.notice).toContain(`content_urls.pdf (${ANNEX_PDF})`);
      expect(sc.notice).toContain('no PDF is published at that URL');
      expectTrailer(result, sc.notice as string);
    });

    it.each([
      ['text beside an image', '<p>Sehr geehrte Damen und Herren,</p><p><img src="/logo.gif"></p>'],
      ['an image inside a link', '<p><a href="https://example.org/"><img src="/a.gif"></a></p>'],
      ['only a data: image', '<p><img src="data:image/gif;base64,R0lGOD"></p>'],
      ['no text and no image', '<p>&#160;</p>'],
    ])('never reads the PDF of a rendition with %s, and adds no notice', async (_shape, html) => {
      serveRendition(html);
      const sc = record(await runToolContract(risGetDocument, ANNEX));

      expect(sc).toMatchObject({ kind: 'full', text_source: 'html' });
      expect(sc.notice).toBeUndefined();
      expect(fetchDocumentBytes).not.toHaveBeenCalled();
    });

    it('outlines one too large to inline, its notice ahead of the outline guidance', async () => {
      const image =
        '<p><img src="/Dokumente/RegV/REGV_662F23A5_A6D4_44F4_8120_16B96A5B9BD0/Temp60943112-08d8-4f83-a9f6-5becd01a4391.0001.gif" /></p>';
      serveRendition(image.repeat(400));
      servePdf(NO_TEXT_PDF);
      const sc = record(await runToolContract(risGetDocument, ANNEX));

      expect(sc).toMatchObject({ kind: 'outline', text_source: 'html', truncated: true });
      expect(sc.sections?.[0]?.name).toMatch(/^Part 1 of \d+$/u);
      const notice = sc.notice as string;
      expect(notice.startsWith('This document’s html rendition carries only 400 page images')).toBe(
        true,
      );
      expect(notice).toContain('Document too large to return in full');
    });

    it('reads its PDF only within the call’s one deadline', async () => {
      vi.useFakeTimers();
      fetchDocumentContent.mockImplementation(
        (url: string) =>
          new Promise((resolve) => {
            setTimeout(() => {
              resolve({ text: IMAGE_ONLY_HTML, byteSize: IMAGE_ONLY_HTML.length, url });
            }, 40_000);
          }),
      );
      servePdf(TEXT_LAYER_PDF);
      const pending = runToolContract(risGetDocument, ANNEX);
      await vi.advanceTimersByTimeAsync(60_000);
      const sc = record(await pending);

      expect(fetchDocumentBytes).not.toHaveBeenCalled();
      expect(imageSources(sc.text as string)).toEqual(PAGE_IMAGES);
      expect(sc.notice).toContain('carries only 15 page images and no extractable text');
      expect(sc.notice).toContain('within this call’s time budget');
    });

    it('aborts its PDF fetch on caller cancellation rather than degrading', async () => {
      serveRendition(IMAGE_ONLY_HTML);
      const fetchMock = hangingFetch();
      overNetwork(fetchMock);
      const spy = vi.spyOn(pdfParser, 'extractText');
      const controller = new AbortController();
      const ctx = createMockContext({ errors: risGetDocument.errors, signal: controller.signal });
      const pending = Promise.resolve(
        risGetDocument.handler(risGetDocument.input.parse(ANNEX), ctx),
      ).catch((e: unknown) => e);
      await vi.waitFor(() => {
        expect(fetchMock).toHaveBeenCalledTimes(1);
      });
      controller.abort();
      const err = await pending;

      expect(err).toBeInstanceOf(McpError);
      expect((err as McpError).code).toBe(JsonRpcErrorCode.RequestCancelled);
      expect(spy).not.toHaveBeenCalled();
    });
  });

  it('fails a missing PDF extractor as a configuration error, not a degraded success', async () => {
    servePdf(TEXT_LAYER_PDF);
    vi.spyOn(pdfParser, 'extractText').mockRejectedValue(
      configurationError('Install "unpdf" to use PDF text extraction: bun add unpdf'),
    );
    const err = await contractError(risGetDocument, MRP);

    expect(err.code).toBe(JsonRpcErrorCode.ConfigurationError);
  });

  it('aborts the PDF fetch on caller cancellation and never starts extraction', async () => {
    const fetchMock = hangingFetch();
    overNetwork(fetchMock);
    const spy = vi.spyOn(pdfParser, 'extractText');
    const controller = new AbortController();
    const ctx = createMockContext({ errors: risGetDocument.errors, signal: controller.signal });
    const pending = Promise.resolve(
      risGetDocument.handler(risGetDocument.input.parse(MRP), ctx),
    ).catch((e: unknown) => e);
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
    controller.abort();
    const err = await pending;

    // Thrown, not absorbed into a degraded success.
    expect(err).toBeInstanceOf(McpError);
    expect((err as McpError).code).toBe(JsonRpcErrorCode.RequestCancelled);
    const init = fetchMock.mock.calls[0]?.[1] as { signal: AbortSignal };
    expect(init.signal.aborted).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(spy).not.toHaveBeenCalled();
  });

  it('runs two concurrent extractions one after the other', async () => {
    servePdf(TEXT_LAYER_PDF);
    const realExtract = pdfParser.extractText.bind(pdfParser);
    const events: string[] = [];
    let releaseFirst = (): void => {};
    const firstHeld = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let calls = 0;
    vi.spyOn(pdfParser, 'extractText').mockImplementation(async (input, options, context) => {
      calls += 1;
      const n = calls;
      events.push(`start ${n}`);
      if (n === 1) await firstHeld;
      const result = await realExtract(input, options, context);
      events.push(`end ${n}`);
      return result;
    });

    const first = runToolContract(risGetDocument, MRP);
    await vi.waitFor(() => {
      expect(events).toEqual(['start 1']);
    });
    const second = runToolContract(risGetDocument, {
      application: 'Upts',
      document_number: 'UPTS_2026_1',
    });
    await vi.waitFor(() => {
      expect(fetchDocumentBytes).toHaveBeenCalledTimes(2);
    });
    // One macrotask turn drains every microtask the second call queued after its fetch: without
    // the slot, its extraction would have started by now.
    await new Promise((resolve) => setImmediate(resolve));
    expect(events).toEqual(['start 1']);

    releaseFirst();
    const results = await Promise.all([first, second]);
    expect(events).toEqual(['start 1', 'end 1', 'start 2', 'end 2']);
    for (const result of results) expect(record(result).text_source).toBe('pdf');
  });

  it('counts the wait for the extraction slot against the call’s deadline', async () => {
    vi.useFakeTimers();
    servePdf(TEXT_LAYER_PDF);
    let releaseFirst = (): void => {};
    const firstHeld = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const spy = vi.spyOn(pdfParser, 'extractText').mockImplementationOnce(async () => {
      await firstHeld;
      return { totalPages: 1, text: ['Erste Seite'] };
    });

    const first = runToolContract(risGetDocument, MRP);
    const second = runToolContract(risGetDocument, {
      application: 'Upts',
      document_number: 'UPTS_2026_1',
    });
    await vi.advanceTimersByTimeAsync(60_000);
    const waited = record(await second);

    expect(waited.text).toBeUndefined();
    expect(waited.notice).toContain('Upts publishes a PDF only');
    expect(waited.notice).toContain('within this call’s time budget');
    expect(spy).toHaveBeenCalledTimes(1);

    releaseFirst();
    expect(record(await first).text).toBe('--- Page 1 of 1 ---\nErste Seite');
  });
});

describe('risGetDocument — overflow (outline + selective retrieval)', () => {
  it('returns a §/Artikel section outline for an oversized markdown document', async () => {
    const html = oversizedArticlesHtml();
    fetchDocumentContent.mockResolvedValue({ text: html, byteSize: html.length, url: 'https://x' });
    const ctx = createMockContext({ errors: risGetDocument.errors });
    const input = risGetDocument.input.parse({
      document_number: 'NOR40262691',
      application: 'BrKons',
    });
    const result = await risGetDocument.handler(input, ctx);

    expect(result.kind).toBe('outline');
    expect(result.truncated).toBe(true);
    expect(result.text).toBeUndefined();
    expect(result.byte_size).toBeGreaterThan(OUTLINE_BUDGET_BYTES);
    expect(result.sections?.length).toBeGreaterThanOrEqual(2);
    // Each ~48 KB Artikel exceeds OUTLINE_BUDGET_BYTES with no inner headings, so it is cut into
    // (Part n of N) entries grouped in document order within each top-level Artikel.
    expect(result.sections?.map((section) => section.name)).toContain('Artikel 1 (Part 1 of 3)');
    // Sections come largest-first with a positive byte size.
    expect(result.sections?.every((section) => section.bytes > 0)).toBe(true);
    // The content URLs for the whole artifact stay on the outline arm.
    expect(result.content_urls.html).toContain('/Dokumente/');

    const notice = getEnrichment(ctx).notice as string;
    expect(notice).toContain('ris_get_document');
    expect(notice).toContain('sections');
    expect(notice).toContain('cut at line breaks into "<section> (Part n of N)"');

    // format() renders the outline arm (kind + section names/sizes) for content[] clients.
    const text = (risGetDocument.format!(result)[0] as { type: 'text'; text: string }).text;
    expect(text).toContain('outline');
    expect(text).toContain('Artikel 1 (Part 1 of 3)');
    expect(text).toContain('truncated');
  });

  it('returns the selected section’s text on a sections re-call', async () => {
    const html = oversizedArticlesHtml();
    fetchDocumentContent.mockResolvedValue({ text: html, byteSize: html.length, url: 'https://x' });
    const ctx = createMockContext({ errors: risGetDocument.errors });
    const input = risGetDocument.input.parse({
      document_number: 'NOR40262691',
      application: 'BrKons',
      sections: ['Artikel 2'],
    });
    const result = await risGetDocument.handler(input, ctx);

    expect(result.kind).toBe('full');
    expect(result.sections).toBeUndefined();
    expect(result.truncated).toBeUndefined();
    expect(result.text).toContain('xSECTIONx2x');
    expect(result.text).not.toContain('xSECTIONx5x');
    expect(result.byte_size).toBeGreaterThan(0);
  });

  // The budget was calibrated before the screen-reader strip roughly halved every rendered
  // byte count, and stopped reaching the government bills it was written for — they came
  // back whole at 144–199 KB. A document in this band routes through the outline again.
  it('outlines a document sized between the current budget and the pre-#16 calibration', async () => {
    const html = midSizedArticlesHtml();
    fetchDocumentContent.mockResolvedValue({ text: html, byteSize: html.length, url: 'https://x' });
    const ctx = createMockContext({ errors: risGetDocument.errors });
    const input = risGetDocument.input.parse({
      document_number: 'NOR40262691',
      application: 'BrKons',
    });
    const result = await risGetDocument.handler(input, ctx);

    expect(result.byte_size).toBeGreaterThan(OUTLINE_BUDGET_BYTES);
    expect(result.byte_size).toBeLessThan(500_000);
    expect(result.kind).toBe('outline');
    expect(result.truncated).toBe(true);
    expect(result.text).toBeUndefined();
    expect(result.sections).toHaveLength(6);
    expect(getEnrichment(ctx).notice).toContain('too large to return in full');
  });

  // The budget used to bound segmentable markdown only: a court decision, gazette body or
  // consolidated promulgation record carries no §/Artikel/Anlage headings, so the extractor
  // returned nothing and `outlineOnOverflow`'s two-entry floor sent the document back whole
  // at any size. Those renditions are now cut into contiguous byte windows, which is what
  // the roster advertises and what a sections:[…] re-call retrieves.
  it('windows a heading-free rendition that overflows the budget', async () => {
    const { ctx, result } = await callTool(headingFreeDecisionHtml(400), {
      document_number: 'JJT_20260101_BVWG_001',
      application: 'Bvwg',
    });

    expect(result.byte_size).toBeGreaterThan(OUTLINE_BUDGET_BYTES);
    expect(result.kind).toBe('outline');
    expect(result.truncated).toBe(true);
    expect(result.text).toBeUndefined();

    // Document order, not the largest-first sort `outlineOnOverflow` applies: a caller that
    // walks sections[] in array order — the obvious way to read a windowed roster — has to
    // get the document in the order it was written.
    const names = result.sections?.map((section) => section.name) ?? [];
    const count = names.length;
    expect(count).toBeGreaterThanOrEqual(2);
    expect(names).toEqual(Array.from({ length: count }, (_, i) => `Part ${i + 1} of ${count}`));
    // Every window fits the budget, and together they account for the document exactly.
    expect(result.sections?.every((section) => section.bytes <= OUTLINE_BUDGET_BYTES)).toBe(true);
    expect(result.sections?.reduce((sum, section) => sum + section.bytes, 0)).toBe(
      result.byte_size,
    );

    const notice = getEnrichment(ctx).notice as string;
    expect(notice).toContain('contiguous windows');
    expect(notice).toContain('line breaks');
    expect(notice).toContain('"Part 1 of');
  });

  it('splits a barely-over-budget decision evenly rather than into a runt tail', async () => {
    const { result } = await callTool(headingFreeDecisionHtml(150), {
      document_number: 'JJT_20260101_BVWG_002',
      application: 'Bvwg',
    });

    expect(result.byte_size).toBeGreaterThan(OUTLINE_BUDGET_BYTES);
    expect(result.byte_size).toBeLessThan(2 * OUTLINE_BUDGET_BYTES);
    expect(result.sections).toHaveLength(2);
    // Filling the budget would leave a scrap behind the first window; an even split does not.
    const half = (result.byte_size ?? 0) / 2;
    for (const section of result.sections ?? []) {
      expect(section.bytes).toBeGreaterThan(half * 0.9);
      expect(section.bytes).toBeLessThan(half * 1.1);
    }
  });

  it('retrieves one named window and nothing from its neighbours', async () => {
    const html = headingFreeDecisionHtml(400);
    const { result: outline } = await callTool(html, {
      document_number: 'JJT_20260101_BVWG_001',
      application: 'Bvwg',
    });
    const target = outline.sections?.find((section) => section.name.startsWith('Part 2 of '));
    expect(target).toBeDefined();

    const { ctx, result } = await callTool(html, {
      document_number: 'JJT_20260101_BVWG_001',
      application: 'Bvwg',
      sections: [target?.name as string],
    });

    expect(result.kind).toBe('full');
    expect(result.truncated).toBeUndefined();
    expect(result.byte_size).toBe(target?.bytes);
    // The document opens in the first window and ends in the last — neither is this one.
    expect(result.text).not.toContain('xPARAx0x');
    expect(result.text).not.toContain('xPARAx399x');
    expect(result.text).toContain('xPARAx');
    expect(getEnrichment(ctx).notice).toBeUndefined();
  });

  // The property the whole roster rests on: what the outline advertises is what a re-call can
  // retrieve. Every advertised name resolves on its own, and the windows account for the
  // document byte for byte.
  it.each([
    ['a windowed roster', () => headingFreeDecisionHtml(400)],
    ['a section roster', midSizedArticlesHtml],
  ])('resolves every entry %s advertises', async (_label, buildHtml) => {
    const html = buildHtml();
    const { result: outline } = await callTool(html, {});
    const entries = outline.sections ?? [];
    expect(entries.length).toBeGreaterThanOrEqual(2);

    let retrieved = 0;
    for (const entry of entries) {
      const { result } = await callTool(html, { sections: [entry.name] });
      expect(result.kind).toBe('full');
      expect(result.text).toBeDefined();
      expect(result.byte_size).toBe(entry.bytes);
      retrieved += result.byte_size ?? 0;
    }
    expect(retrieved).toBe(entries.reduce((sum, entry) => sum + entry.bytes, 0));
  });

  // The roster exists so a caller can retrieve the document in pieces, which only holds if
  // the pieces go back together. Naming every window in one call has to return the document
  // and nothing else — a separator between entries would put bytes on the wire that are not
  // in the document, and in a table-heavy body would split a table at the seam.
  it.each([
    ['every window', () => headingFreeDecisionHtml(400)],
    ['every section', midSizedArticlesHtml],
  ])('reassembles the document byte for byte when %s is named at once', async (_l, buildHtml) => {
    const html = buildHtml();
    const { result: outline } = await callTool(html, {});
    const entries = outline.sections ?? [];
    expect(entries.length).toBeGreaterThanOrEqual(2);

    const { result } = await callTool(html, { sections: entries.map((entry) => entry.name) });
    expect(result.kind).toBe('full');
    expect(result.byte_size).toBe(entries.reduce((sum, entry) => sum + entry.bytes, 0));
    expect(result.byte_size).toBe(outline.byte_size);
  });

  it('discloses a windowed roster as an overflow, not a selector mismatch', async () => {
    const { ctx, result } = await callTool(headingFreeDecisionHtml(400), {
      document_number: 'JJT_20260101_BVWG_001',
      application: 'Bvwg',
      sections: ['Artikel 2'],
    });

    expect(result.kind).toBe('outline');
    expect(result.truncated).toBe(true);
    const notice = getEnrichment(ctx).notice as string;
    expect(notice).toContain('"Artikel 2"');
    expect(notice).toContain('contiguous byte windows');
    // The under-budget wording would be false here — this roster exists because of the budget.
    expect(notice).not.toContain('not a size overflow');
  });

  it('returns full text unchanged for a document under the budget', async () => {
    fetchDocumentContent.mockResolvedValue({
      text: '<p>Hello <b>World</b></p>',
      byteSize: 25,
      url: 'https://x',
    });
    const ctx = createMockContext({ errors: risGetDocument.errors });
    const input = risGetDocument.input.parse({
      document_number: 'NOR40262691',
      application: 'BrKons',
    });
    const result = await risGetDocument.handler(input, ctx);

    expect(result.kind).toBe('full');
    expect(result.text).toContain('World');
    expect(result.truncated).toBeUndefined();
    expect(result.sections).toBeUndefined();
    expect(result.byte_size).toBeLessThan(1000);
  });

  // Windowing is markdown-only. A raw rendition is the published artifact byte for byte and a
  // mid-document slice of either is not well-formed, so neither is ever cut into sections —
  // an oversized one is handed back as a link to the whole artifact instead (#36).
  it.each(['html', 'xml'] as const)(
    'never outlines an oversized raw %s rendition',
    async (format) => {
      const bigText =
        format === 'html' ? 'A'.repeat(500_050) : `<Dokument>${'B'.repeat(500_050)}\n`.repeat(2);
      const { result } = await callTool(bigText, { format });

      expect(result.kind).toBe('link');
      expect(result.text).toBeUndefined();
      expect(result.sections).toBeUndefined();
      expect(result.content_urls.html).toBe(
        'https://ogd.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40262691/NOR40262691.html',
      );
    },
  );
});

// An amending act quotes the text it inserts — whole new articles and §§, headings included —
// between „ and “. Those headings belong to the article quoting them, so they never start an
// outline entry of their own (#103).
describe('risGetDocument — headings quoted in an amending act (#103)', () => {
  const B_VG_NOVELLE = { document_number: 'BGBLA_2012_I_51', application: 'BgblAuth' };
  const DSG_NOVELLE = { document_number: 'BGBLA_2018_I_24', application: 'BgblAuth' };
  const WIEN_NOVELLE = { document_number: 'LGBLA_WI_20261109_40', application: 'LgblAuth' };
  const B_VG_ARTIKEL_1_SUBS = [
    'Artikel 1 — Vorspann',
    'Artikel 1 — Änderung des Bundes-Verfassungsgesetzes',
    'Artikel 1 — „B. Ordentliche Gerichtsbarkeit“',
    'Artikel 1 — „B. Verfassungsgerichtsbarkeit“ (Part 1 of 2)',
    'Artikel 1 — „B. Verfassungsgerichtsbarkeit“ (Part 2 of 2)',
  ];
  const B_VG_ENTRIES = [
    'Präambel',
    ...B_VG_ARTIKEL_1_SUBS,
    ...Array.from({ length: 9 }, (_, i) => `Artikel ${i + 2}`),
  ];

  it('outlines BGBLA_2012_I_51 by its own ten articles, splitting oversized Artikel 1 by its unquoted inner headings', async () => {
    const { ctx, result } = await callTool(B_VG_NOVELLE_HTML, B_VG_NOVELLE);

    expect(result.kind).toBe('outline');
    expect(result.byte_size).toBe(95_698);
    const sections = result.sections ?? [];
    expect(sections.map((section) => section.name).toSorted()).toEqual(B_VG_ENTRIES.toSorted());
    // Artikel 1 (73,506 B) is the largest top-level section, so its five sub-entries lead in
    // document order and sum to the exact unsplit byte count, none over 40,000 B.
    expect(sections.slice(0, 5).map((section) => section.name)).toEqual(B_VG_ARTIKEL_1_SUBS);
    expect(sections.slice(0, 5).reduce((sum, section) => sum + section.bytes, 0)).toBe(73_506);
    expect(sections.every((section) => section.bytes <= OUTLINE_BUDGET_BYTES)).toBe(true);
    expect(sections.reduce((sum, section) => sum + section.bytes, 0)).toBe(95_698);
    expect(getEnrichment(ctx).notice).toContain('split by their own headings');
    expect(getEnrichment(ctx).notice).toContain('(Part n of N)');
    // Neither the B-VG articles it quotes nor the §§ quoted in Artikel 6 and 9 are entries.
    for (const quoted of ['Artikel 129', 'Artikel 136', 'Artikel 6 § 1a', 'Artikel 9 § 80']) {
      expect(sections.map((section) => section.name)).not.toContain(quoted);
    }
  });

  it('returns the whole of Artikel 1 via parent-name compatibility, up to the heading of Artikel 2', async () => {
    const { ctx, result } = await callTool(B_VG_NOVELLE_HTML, {
      ...B_VG_NOVELLE,
      sections: ['Artikel 1'],
    });

    expect(result.kind).toBe('full');
    expect(result.byte_size).toBe(73_506);
    expect(getEnrichment(ctx).notice).toBe(
      `"Artikel 1" (split into ${B_VG_ARTIKEL_1_SUBS.map((name) => `"${name}"`).join(', ')}): a section over the ${OUTLINE_BUDGET_BYTES}-byte budget, split in this document’s outline, so it returns the full unsplit section. Select individual sub-entries in parentheses for smaller pieces.`,
    );
    const text = result.text as string;
    expect(text.startsWith('## Artikel 1')).toBe(true);
    // Items 61 onward and the quoted Anlage used to fall under a quoted Artikel 136.
    for (const quoted of [
      '### Artikel 129.',
      '### Artikel 136.',
      '## „Anlage',
      '## J. Land Wien',
    ]) {
      expect(text).toContain(quoted);
    }
    const { result: both } = await callTool(B_VG_NOVELLE_HTML, {
      ...B_VG_NOVELLE,
      sections: ['Artikel 1', 'Artikel 2'],
    });
    expect((both.text as string).slice(text.length).startsWith('## Artikel 2')).toBe(true);
  });

  it.each([
    ['Artikel 6', '### § 1a.'],
    ['Artikel 9', '### § 80.'],
  ])('keeps a § quoted in %s inside it', async (article, heading) => {
    const { result } = await callTool(B_VG_NOVELLE_HTML, { ...B_VG_NOVELLE, sections: [article] });
    expect(result.kind).toBe('full');
    expect(result.text).toContain(heading);
  });

  it('folds the §§ LGBLA_WI_20261109_40 quotes into Artikel I and keeps Artikel II’s own §§', async () => {
    const { result } = await callTool(WIEN_NOVELLE_HTML, { ...WIEN_NOVELLE, sections: ['?'] });

    expect(result.kind).toBe('outline');
    const names = result.sections?.map((section) => section.name) ?? [];
    expect(names.toSorted()).toEqual(
      [
        'Präambel',
        'Artikel I',
        'Artikel II',
        ...Array.from({ length: 11 }, (_, i) => `Artikel II § ${i + 1}`),
        'Artikel III',
        'Artikel IV',
      ].toSorted(),
    );

    const { result: artikelI } = await callTool(WIEN_NOVELLE_HTML, {
      ...WIEN_NOVELLE,
      sections: ['Artikel I'],
    });
    expect(artikelI.byte_size).toBe(892 + 3_307 + 1_276);
    expect(artikelI.text).toMatch(/^#+ § 7g\./mu);
    expect(artikelI.text).toMatch(/^#+ § 138a\./mu);
  });

  it('returns BGBLA_2018_I_24 whole, since its only headings are quoted', async () => {
    const { ctx, result } = await callTool(DSG_NOVELLE_HTML, DSG_NOVELLE);
    expect(result.kind).toBe('full');
    expect(result.byte_size).toBe(11_905);
    expect(result.sections).toBeUndefined();
    expect(getEnrichment(ctx).notice).toBeUndefined();

    // A name that is no heading of it at all still gets the whole document.
    const { ctx: selected, result: whole } = await callTool(DSG_NOVELLE_HTML, {
      ...DSG_NOVELLE,
      sections: ['§ 99'],
    });
    expect(whole.text).toBe(result.text);
    expect(getEnrichment(selected).notice).toContain('no addressable entries');
  });

  it('serves the same outline on both surfaces', async () => {
    serveRendition(B_VG_NOVELLE_HTML);
    const result = await runToolContract(risGetDocument, B_VG_NOVELLE);
    const { sections } = result.structuredContent as { sections: { name: string }[] };
    expect(sections.map((section) => section.name).toSorted()).toEqual(B_VG_ENTRIES.toSorted());
    const text = readCommonMark(contentText(result));
    for (const name of B_VG_ENTRIES) expect(text).toContain(name);
    expect(text).not.toContain('Artikel 129');
  });

  // 0.6.1 split an amending act at the headings it quotes, so its outline offered names no entry
  // carries now. Each still selects its quoted passage, never the outline of a miss.
  const utf8 = (text: string) => new TextEncoder().encode(text).length;
  const markdownOf = (html: string, documentNumber: string, segment: string) =>
    toMarkdown(
      html,
      `https://ogd.ris.bka.gv.at/Dokumente/${segment}/${documentNumber}/${documentNumber}.html`,
    ).markdown;
  const B_VG_MARKDOWN = markdownOf(B_VG_NOVELLE_HTML, 'BGBLA_2012_I_51', 'BgblAuth');
  const WIEN_MARKDOWN = markdownOf(WIEN_NOVELLE_HTML, 'LGBLA_WI_20261109_40', 'LgblAuth');

  /**
   * Every name 0.6.1's outline listed that the outline no longer does: the code-unit span of the
   * markdown 0.6.1 returned for it, that span's UTF-8 size, the size it returns now, and the
   * entry quoting it. Equal sizes are the same bytes. A smaller size is the same text cut at the
   * “ closing its quotation, where 0.6.1 ran on into the items after it.
   */
  const B_VG_ORDENTLICHE = 'Artikel 1 — „B. Ordentliche Gerichtsbarkeit“';
  it.each([
    ['BGBLA_2012_I_51', 'Artikel 129', 13_198, 13_471, 276, 276, B_VG_ORDENTLICHE],
    ['BGBLA_2012_I_51', 'Artikel 130', 13_471, 15_564, 2_129, 2_129, B_VG_ORDENTLICHE],
    ['BGBLA_2012_I_51', 'Artikel 131', 15_564, 18_305, 2_796, 2_796, B_VG_ORDENTLICHE],
    ['BGBLA_2012_I_51', 'Artikel 132', 18_305, 19_696, 1_404, 1_404, B_VG_ORDENTLICHE],
    ['BGBLA_2012_I_51', 'Artikel 133', 19_696, 22_347, 2_676, 2_676, B_VG_ORDENTLICHE],
    ['BGBLA_2012_I_51', 'Artikel 134', 22_347, 26_448, 4_179, 4_179, B_VG_ORDENTLICHE],
    ['BGBLA_2012_I_51', 'Artikel 135', 26_448, 29_051, 2_630, 2_630, B_VG_ORDENTLICHE],
    ['BGBLA_2012_I_51', 'Artikel 135a', 29_051, 29_716, 674, 674, B_VG_ORDENTLICHE],
    ['BGBLA_2012_I_51', 'Artikel 136', 29_716, 72_599, 44_109, 1_222, B_VG_ORDENTLICHE],
    ['BGBLA_2012_I_51', 'Artikel 6 § 1a', 81_983, 82_397, 429, 228, 'Artikel 6'],
    ['BGBLA_2012_I_51', 'Artikel 9 § 80', 89_963, 90_810, 883, 292, 'Artikel 9'],
    ['LGBLA_WI_20261109_40', 'Artikel I § 7g', 1_536, 4_740, 3_307, 1_350, 'Artikel I'],
    ['LGBLA_WI_20261109_40', 'Artikel I § 138a', 4_740, 5_996, 1_276, 1_271, 'Artikel I'],
  ] as const)(
    'selects %s’s former entry %s as its quoted passage',
    async (document, name, start, end, formerBytes, bytes, within) => {
      const [html, markdown, addressing] =
        document === 'BGBLA_2012_I_51'
          ? [B_VG_NOVELLE_HTML, B_VG_MARKDOWN, B_VG_NOVELLE]
          : [WIEN_NOVELLE_HTML, WIEN_MARKDOWN, WIEN_NOVELLE];
      const former = markdown.slice(start, end);
      expect(utf8(former)).toBe(formerBytes);
      expect(former).toMatch(/^### +§|^### Artikel/u);

      const { ctx, result } = await callTool(html, { ...addressing, sections: [name] });
      expect(result.kind).toBe('full');
      expect(result.byte_size).toBe(bytes);
      const text = result.text as string;
      if (bytes === formerBytes) {
        expect(text).toBe(former);
      } else {
        expect(text.length).toBeLessThan(former.length);
        expect(former.startsWith(text)).toBe(true);
        expect(markdown[start + text.length]).toBe('“');
      }
      expect(getEnrichment(ctx).notice).toBe(
        `"${name}" (in "${within}"): a heading inside quoted replacement text, not an entry of this document’s outline, so it returns its quoted passage — from the heading to the next heading or the close of the quotation. Select the entry in parentheses for the text around it.`,
      );
    },
  );

  it('stops Artikel 6 § 1a at the close of its quotation, where 0.6.1 ran on into item 2', async () => {
    const former = B_VG_MARKDOWN.slice(81_983, 82_397);
    const { result } = await callTool(B_VG_NOVELLE_HTML, {
      ...B_VG_NOVELLE,
      sections: ['Artikel 6 § 1a'],
    });
    const text = result.text as string;
    expect(text.startsWith('### § 1a.')).toBe(true);
    expect(text.endsWith('besorgt werden.')).toBe(true);
    expect(former.slice(text.length)).toMatch(
      /^“\n\n2\. Dem § 10 wird folgender Abs\. 5 angefügt/u,
    );
    expect(text).not.toContain('Dem § 10');
  });

  // The act's own entries, as the outline lists them — top-level sections largest first, with
  // oversized Artikel 1's sub-entries grouped in document order — whatever is selected.
  const B_VG_OUTLINE = [
    ['Artikel 1 — Vorspann', 40],
    ['Artikel 1 — Änderung des Bundes-Verfassungsgesetzes', 5_639],
    ['Artikel 1 — „B. Ordentliche Gerichtsbarkeit“', 26_216],
    ['Artikel 1 — „B. Verfassungsgerichtsbarkeit“ (Part 1 of 2)', 20_849],
    ['Artikel 1 — „B. Verfassungsgerichtsbarkeit“ (Part 2 of 2)', 20_762],
    ['Artikel 9', 6_133],
    ['Artikel 3', 5_069],
    ['Artikel 2', 2_744],
    ['Artikel 10', 2_349],
    ['Artikel 8', 1_659],
    ['Präambel', 1_023],
    ['Artikel 7', 999],
    ['Artikel 6', 775],
    ['Artikel 5', 732],
    ['Artikel 4', 709],
  ];
  const WIEN_OUTLINE = [
    ['Artikel I', 5_475],
    ['Artikel II § 4', 4_670],
    ['Artikel II § 3', 3_902],
    ['Artikel II § 2', 2_884],
    ['Artikel II § 7', 2_059],
    ['Artikel II § 6', 1_942],
    ['Artikel II § 5', 1_451],
    ['Präambel', 696],
    ['Artikel II § 8', 634],
    ['Artikel II § 9', 441],
    ['Artikel II § 1', 428],
    ['Artikel IV', 402],
    ['Artikel II § 11', 347],
    ['Artikel II', 261],
    ['Artikel II § 10', 257],
    ['Artikel III', 181],
  ];

  it.each([
    ['BGBLA_2012_I_51', 'Artikel 129', B_VG_OUTLINE],
    ['LGBLA_WI_20261109_40', 'Artikel I § 7g', WIEN_OUTLINE],
  ] as const)(
    'keeps %s’s outline to its own entries, %s never among them',
    async (document, formerName, outline) => {
      const [html, addressing] =
        document === 'BGBLA_2012_I_51'
          ? [B_VG_NOVELLE_HTML, B_VG_NOVELLE]
          : [WIEN_NOVELLE_HTML, WIEN_NOVELLE];
      const { ctx, result } = await callTool(html, { ...addressing, sections: ['Artikel 77'] });
      expect(result.kind).toBe('outline');
      expect(result.sections?.map(({ name, bytes }) => [name, bytes])).toEqual(outline);
      expect(getEnrichment(ctx).notice).toContain('"Artikel 77" named no section');

      // Selected beside a name that matches nothing, the former entry returns and the other is
      // skipped, with examples from the same roster.
      const { ctx: mixed, result: partial } = await callTool(html, {
        ...addressing,
        sections: [formerName, 'Artikel 77'],
      });
      expect(partial.kind).toBe('full');
      const notice = getEnrichment(mixed).notice ?? '';
      expect(notice).toContain(`"${formerName}" (in "`);
      expect(notice).toContain(
        `"Artikel 77" named no entry of this document and was skipped. This document has ${outline.length} §/Artikel/Anlage sections`,
      );
      expect(notice).toContain(
        `e.g. ${outline
          .slice(0, 3)
          .map(([name]) => `"${name}"`)
          .join(', ')}.`,
      );
    },
  );

  it('returns a former entry inside a selected entry once, and keeps document order', async () => {
    const { result: artikel1 } = await callTool(B_VG_NOVELLE_HTML, {
      ...B_VG_NOVELLE,
      sections: ['Artikel 1'],
    });
    const { ctx, result: both } = await callTool(B_VG_NOVELLE_HTML, {
      ...B_VG_NOVELLE,
      sections: ['Artikel 129', 'Artikel 1'],
    });
    expect(both.text).toBe(artikel1.text);
    expect(both.byte_size).toBe(73_506);
    expect(getEnrichment(ctx).notice).toContain(`"Artikel 129" (in "${B_VG_ORDENTLICHE}")`);
    expect(getEnrichment(ctx).notice).toContain('"Artikel 1" (split into ');

    // Two former entries and an entry, requested out of order, come back in document order.
    const { result: ordered } = await callTool(B_VG_NOVELLE_HTML, {
      ...B_VG_NOVELLE,
      sections: ['Artikel 2', 'Artikel 6 § 1a', 'Artikel 129'],
    });
    const artikel2 = (
      await callTool(B_VG_NOVELLE_HTML, { ...B_VG_NOVELLE, sections: ['Artikel 2'] })
    ).result.text as string;
    const paragraph1a = B_VG_MARKDOWN.slice(
      81_983,
      B_VG_MARKDOWN.indexOf('“\n\n2. Dem § 10 wird', 81_983),
    );
    expect(utf8(paragraph1a)).toBe(228);
    expect(ordered.text).toBe(B_VG_MARKDOWN.slice(13_198, 13_471) + artikel2 + paragraph1a);
  });

  it('returns a former entry of BGBLA_2018_I_24, which has no outline, as its quoted passage', async () => {
    const markdown = markdownOf(DSG_NOVELLE_HTML, 'BGBLA_2018_I_24', 'BgblAuth');
    const { ctx, result } = await callTool(DSG_NOVELLE_HTML, {
      ...DSG_NOVELLE,
      sections: ['§ 9'],
    });
    expect(result.kind).toBe('full');
    expect(result.text).toBe(
      markdown.slice(3_084, markdown.indexOf('“\n\n8. § 11 samt Überschrift lautet', 3_084)),
    );
    expect(result.byte_size).toBe(1_790);
    expect(getEnrichment(ctx).notice).toBe(
      '"§ 9": a heading inside quoted replacement text in a document with no outline entries, so it returns its quoted passage — from the heading to the next heading or the close of the quotation. Re-call without sections:[…] for the whole document.',
    );

    const { ctx: mixed } = await callTool(DSG_NOVELLE_HTML, {
      ...DSG_NOVELLE,
      sections: ['§ 9', '§ 99'],
    });
    expect(getEnrichment(mixed).notice).toContain(
      '"§ 99" named no heading of this document and was skipped.',
    );
    expect(getEnrichment(mixed).notice).not.toContain('e.g.');
  });

  it('returns a former entry and its notice on both surfaces', async () => {
    serveRendition(B_VG_NOVELLE_HTML);
    const result = await runToolContract(risGetDocument, {
      ...B_VG_NOVELLE,
      sections: ['Artikel 135a'],
    });
    const passage = B_VG_MARKDOWN.slice(29_051, 29_716);
    const { kind, notice, text } = result.structuredContent as {
      kind: string;
      notice?: string;
      text?: string;
    };
    expect(kind).toBe('full');
    expect(text).toBe(passage);
    expect(notice).toContain(`"Artikel 135a" (in "${B_VG_ORDENTLICHE}")`);
    expect(result.content).toHaveLength(2);
    expect(contentText(result)).toContain(passage.trim());
    const trailer = result.content[1];
    if (trailer?.type !== 'text') throw new Error('expected a text trailer in content[]');
    expect(readCommonMark(trailer.text)).toBe(
      ['⟨blockquote_open⟩', notice, '⟨blockquote_close⟩'].join('\n\n'),
    );
  });
});

// A translation prints every heading twice, German then English, and interleaves the two
// languages paragraph by paragraph, so each provision is one entry holding both. Names 0.6.2's
// outline listed for the second-language headings still select the passage they did (#112).
describe('risGetDocument — a translation’s repeated headings (#112)', () => {
  const ERV = { document_number: 'ERV_1962_235', application: 'Erv' };
  const ERV_MARKDOWN = toMarkdown(
    ERV_1962_235_HTML,
    'https://ogd.ris.bka.gv.at/Dokumente/Erv/ERV_1962_235/ERV_1962_235.html',
  ).markdown;
  const GERMAN_1 = ERV_MARKDOWN.indexOf('### § 1.');
  const ENGLISH_1 = ERV_MARKDOWN.indexOf('### § 1.', GERMAN_1 + 1);
  const GERMAN_2 = ERV_MARKDOWN.indexOf('### § 2.');
  const PARAGRAPH_1 = ERV_MARKDOWN.slice(GERMAN_1, GERMAN_2);
  // Every § heading of the act, in both languages, outside the two that RIS no longer prints.
  const ERV_ENTRIES = [
    'Präambel',
    ...Array.from({ length: 20 }, (_, i) => `§ ${i + 1}`),
    '§ 11a',
    ...[22, 23, 25, 26, 27].map((n) => `§ ${n}`),
    'Anlage',
  ];
  const utf8 = (text: string) => new TextEncoder().encode(text).length;

  it('outlines ERV_1962_235 with one entry per provision and no numbered name', async () => {
    const { result } = await callTool(ERV_1962_235_HTML, ERV);

    expect(result.kind).toBe('outline');
    expect(result.byte_size).toBe(85_674);
    const sections = result.sections ?? [];
    expect(sections).toHaveLength(28);
    expect(sections.map((section) => section.name).toSorted()).toEqual(ERV_ENTRIES.toSorted());
    expect(sections.find((section) => section.name === '§ 1')?.bytes).toBe(4_533);
    expect(sections.reduce((sum, section) => sum + section.bytes, 0)).toBe(85_674);
    for (const { name } of sections) expect(name).not.toMatch(/ [([]\d+[)\]]$/u);
  });

  it('returns § 1 whole, Abs. 1–4 in German and in English', async () => {
    const { ctx, result } = await callTool(ERV_1962_235_HTML, { ...ERV, sections: ['§ 1'] });

    expect(result.kind).toBe('full');
    expect(result.byte_size).toBe(4_533);
    expect(result.text).toBe(PARAGRAPH_1);
    const labels = (result.text as string)
      .split('\n')
      .flatMap((line) => /^\(\d\) /u.exec(line) ?? []);
    expect(labels).toEqual(['(1) ', '(1) ', '(2) ', '(2) ', '(3) ', '(3) ', '(4) ', '(4) ']);
    expect(getEnrichment(ctx).notice).toBeUndefined();
  });

  const FORMER_1 =
    '"§ 1 (2)" (now in "§ 1"): a name an earlier outline of this document listed, not an entry of this one, so it returns the passage that name selected then. Select the entry in parentheses for the text around it. A (n) suffix in an earlier outline numbered a repeated heading, never an Absatz.';

  it('selects the former name § 1 (2) as the passage it returned, naming § 1', async () => {
    const { ctx, result } = await callTool(ERV_1962_235_HTML, { ...ERV, sections: ['§ 1 (2)'] });

    expect(result.kind).toBe('full');
    expect(result.byte_size).toBe(4_239);
    expect(result.text).toBe(ERV_MARKDOWN.slice(ENGLISH_1, GERMAN_2));
    expect(utf8(ERV_MARKDOWN.slice(GERMAN_1, ENGLISH_1))).toBe(294);
    expect(getEnrichment(ctx).notice).toBe(FORMER_1);
  });

  it('returns a former name inside a selected entry once', async () => {
    const { ctx, result } = await callTool(ERV_1962_235_HTML, {
      ...ERV,
      sections: ['§ 1 (2)', '§ 1'],
    });
    expect(result.text).toBe(PARAGRAPH_1);
    expect(result.byte_size).toBe(4_533);
    expect(getEnrichment(ctx).notice).toBe(FORMER_1);
  });

  it('names a former name beside one that matches nothing', async () => {
    const { ctx, result } = await callTool(ERV_1962_235_HTML, {
      ...ERV,
      sections: ['§ 2 (2)', '§ 1 (2)', '§ 99'],
    });

    expect(result.kind).toBe('full');
    const notice = getEnrichment(ctx).notice ?? '';
    expect(notice).toContain(
      '"§ 1 (2)" (now in "§ 1"), "§ 2 (2)" (now in "§ 2"): names an earlier outline of this document listed, not entries of this one, so each returns the passage that name selected then. Select the entries in parentheses for the text around each.',
    );
    expect(notice).toContain(
      '"§ 99" named no entry of this document and was skipped. This document has 28 §/Artikel/Anlage sections',
    );
    expect(result.text).toBe(
      ERV_MARKDOWN.slice(ENGLISH_1, GERMAN_2) +
        ERV_MARKDOWN.slice(
          ERV_MARKDOWN.indexOf('### § 2.', GERMAN_2 + 1),
          ERV_MARKDOWN.indexOf('### § 3.'),
        ),
    );
  });

  it('returns a former name and its notice on both surfaces', async () => {
    serveRendition(ERV_1962_235_HTML);
    const result = await runToolContract(risGetDocument, { ...ERV, sections: ['§ 1 (2)'] });
    const { kind, notice, text } = result.structuredContent as {
      kind: string;
      notice?: string;
      text?: string;
    };
    expect(kind).toBe('full');
    expect(text).toBe(ERV_MARKDOWN.slice(ENGLISH_1, GERMAN_2));
    expect(notice).toBe(FORMER_1);
    expect(result.content).toHaveLength(2);
    expect(contentText(result)).toContain((text as string).trim());
    const trailer = result.content[1];
    if (trailer?.type !== 'text') throw new Error('expected a text trailer in content[]');
    expect(readCommonMark(trailer.text)).toBe(
      ['⟨blockquote_open⟩', notice, '⟨blockquote_close⟩'].join('\n\n'),
    );
  });

  // The table of contents names both articles before the body does, so the body's are repeats
  // further apart and take [n].
  it('names ERV_1999_1_165’s articles repeated apart with [2]', async () => {
    const addressing = { document_number: 'ERV_1999_1_165', application: 'Erv' };
    const { result } = await callTool(ERV_ARTICLES_HTML, { ...addressing, sections: ['?'] });
    expect(result.kind).toBe('outline');
    expect(result.sections?.map((section) => section.name).toSorted()).toEqual(
      [
        'Präambel',
        'Artikel 1',
        'Artikel 2',
        'Artikel 1 [2]',
        'Artikel 1 § 1',
        'Artikel 2 [2]',
        'Artikel 2 § 4',
      ].toSorted(),
    );

    const { result: entry } = await callTool(ERV_ARTICLES_HTML, {
      ...addressing,
      sections: ['Artikel 1 [2]'],
    });
    const { ctx, result: former } = await callTool(ERV_ARTICLES_HTML, {
      ...addressing,
      sections: ['Artikel 1 (2)'],
    });
    expect(entry.text?.startsWith('## Artikel 1\n')).toBe(true);
    expect(former.text).toBe(entry.text);
    expect(getEnrichment(ctx).notice).toContain('"Artikel 1 (2)" (now in "Artikel 1 [2]")');
  });

  // RIS indents some translation headings one space, which CommonMark still reads as a heading.
  describe('a heading indented one space (ERV_1979_140)', () => {
    const addressing = { document_number: 'ERV_1979_140', application: 'Erv' };
    const MARKDOWN = toMarkdown(
      ERV_INDENTED_HTML,
      'https://ogd.ris.bka.gv.at/Dokumente/Erv/ERV_1979_140/ERV_1979_140.html',
    ).markdown;
    const GERMAN_29 = MARKDOWN.indexOf(' ### § 29.');
    const ENGLISH_29 = MARKDOWN.indexOf('### § 29.', GERMAN_29 + 2);
    const ENGLISH_28A = MARKDOWN.lastIndexOf('### § 28a.', GERMAN_29);
    const GERMAN_TEXT = 'Der Anspruch kann von der Wirtschaftskammer Österreich';

    it('opens § 29 at the indented German heading', async () => {
      const { result } = await callTool(ERV_INDENTED_HTML, { ...addressing, sections: ['?'] });
      expect(result.sections?.map((section) => section.name).toSorted()).toEqual(
        ['Präambel', '§ 28', '§ 28a', '§ 29', '§ 30'].toSorted(),
      );

      const { ctx, result: paragraph } = await callTool(ERV_INDENTED_HTML, {
        ...addressing,
        sections: ['§ 29'],
      });
      expect(paragraph.text).toBe(MARKDOWN.slice(GERMAN_29, MARKDOWN.indexOf('### § 30.')));
      expect(paragraph.text).toContain(GERMAN_TEXT);
      // 0.6.2 listed § 29 for the English half alone; the entry the outline lists wins.
      expect(getEnrichment(ctx).notice).toBeUndefined();

      const { result: previous } = await callTool(ERV_INDENTED_HTML, {
        ...addressing,
        sections: ['§ 28a'],
      });
      expect(previous.text).not.toContain(GERMAN_TEXT);
    });

    it('selects the former § 28a (2), which held the German § 29, naming both entries', async () => {
      const { ctx, result } = await callTool(ERV_INDENTED_HTML, {
        ...addressing,
        sections: ['§ 28a (2)'],
      });
      expect(result.text).toBe(MARKDOWN.slice(ENGLISH_28A, ENGLISH_29));
      expect(result.text).toContain(GERMAN_TEXT);
      expect(getEnrichment(ctx).notice).toContain(
        '"§ 28a (2)" (now in "§ 28a", "§ 29"): a name an earlier outline of this document listed, not an entry of this one, so it returns the passage that name selected then. Select the entries in parentheses for the text around it.',
      );
    });
  });
});

// A draft's Erläuterungen carry no §/Artikel/Anlage heading of their own — their headings name
// the amendment items they explain — so an oversized one outlines by those headings (#117).
describe('risGetDocument — a document outlined by its own headings (#117)', () => {
  const ERL = {
    document_number: 'BEGUT_F2F0AF89_6E87_449F_A706_0D66F9C28E4A',
    application: 'Begut',
  };
  const ERL_MARKDOWN = toMarkdown(
    ERL_HTML,
    'https://ogd.ris.bka.gv.at/Dokumente/Begut/BEGUT_F2F0AF89_6E87_449F_A706_0D66F9C28E4A/x.html',
  ).markdown;
  const ZU_Z_6 =
    'Zu Z 6, 19, 26 und 29 (§ 2 Abs. 2 Z 2, § 56 bis § 56j und § 140 Abs. 23 EU-JZG) Hintergrund der e-evidence VO';
  // Its 28 headings in document order, the one over the budget in two parts.
  const ERL_ENTRIES = [
    'Erläuterungen I. Allgemeiner Teil Allgemeines',
    'Verhältnis zu Rechtsvorschriften der Europäischen Union:',
    'Kompetenzgrundlage:',
    'Besonderheiten des Normerzeugungsverfahrens',
    'II. Besonderer Teil Artikel 1 (Änderung des Bundesgesetzes über die justizielle Zusammenarbeit in Strafsachen mit den Mitgliedstaaten der Europäischen Union (EU-JZG)) Zu Z 7 (§ 2 Abs. 2 EU-JZG)',
    'Zu Z 8, 9 und 29 (§ 5 – Verfassungsbestimmung, § 5a und § 140 Abs. 24 – Verfassungsbestimmung – EU-JZG)',
    'Zu Z 10 (§ 14 Abs. 3 EU-JZG)',
    'Zu Z 11 (§ 21 Abs. 1 EU-JZG)',
    'Zu Z 12 (§ 23 EU-JZG)',
    'Zu Z 13 (§§ 38a und 38b EU-JZG)',
    'Zu Z 14 (§ 41j EU-JZG)',
    'Zu Z 15 (§ 42b Abs. 4 EU-JZG)',
    'Zu Z 16 und 17 (§ 46 Abs. 4 EU-JZG)',
    'Zu Z 18 (§ 47 Abs. 1 Z 3 EU-JZG)',
    'Zu Z 20 und 22 (§ 55a Abs. 3 und § 55d Abs. 7 EU-JZG)',
    'Zu Z 23 und 27 (§ 55o Abs. 1 und § 57 Abs. 1 EU-JZG)',
    'Zu Z 25 und 28 (§ 55q und § 140 Abs. 16 EU-JZG)',
    `${ZU_Z_6} (Part 1 of 2)`,
    `${ZU_Z_6} (Part 2 of 2)`,
    'Zu Artikel 2 (Änderung des Auslieferungs- und Rechtshilfegesetzes (ARHG)) Zu Z 1 (§ 50 Abs. 4 ARHG)',
    'Zu Z 2 (§ 67a ARHG)',
    'Zu Z 3 (§ 71a ARHG)',
    'Zu Z 4 (§ 74 Abs. 2 ARHG)',
    'Zu Z 5 (§ 76 Abs. 1a ARHG)',
    'Zu Z 6 (§ 76 Abs. 6 ARHG)',
    'Zu Z 7 (§ 76 Abs. 10 ARHG)',
    'Zu Artikel 3 (Änderung des Europäischen Staatsanwaltschafts-Durchführungsgesetzes (EUStA-DG)) Zu Z 1 und 2 (§ 8 EUStA-DG samt Überschrift )',
    'Zu Z 3 und 4 (§ 20 Abs. 1 und 2 EUStA-DG)',
    'Zu Z 5 (§ 21 Abs. 1 EUStA-DG)',
  ];
  const ZU_Z_10 = 'Zu Z 10 (§ 14 Abs. 3 EU-JZG)';
  const PART_2_OF_3 = `"Part 2 of 3" (now in "Zu Z 20 und 22 (§ 55a Abs. 3 und § 55d Abs. 7 EU-JZG)", "Zu Z 23 und 27 (§ 55o Abs. 1 und § 57 Abs. 1 EU-JZG)", "Zu Z 25 und 28 (§ 55q und § 140 Abs. 16 EU-JZG)", "${ZU_Z_6} (Part 1 of 2)", "${ZU_Z_6} (Part 2 of 2)"): a name an earlier outline of this document listed, not an entry of this one, so it returns the passage that name selected then. Select the entries in parentheses for the text around it.`;

  it('outlines BEGUT_F2F0AF89’s Erläuterungen by their 28 headings, in document order', async () => {
    const { ctx, result } = await callTool(ERL_HTML, ERL);

    expect(result.kind).toBe('outline');
    expect(result.byte_size).toBe(103_755);
    const sections = result.sections ?? [];
    expect(sections.map((section) => section.name)).toEqual(ERL_ENTRIES);
    expect(sections.find((section) => section.name === ZU_Z_10)?.bytes).toBe(1_280);
    expect(
      sections.filter((section) => section.name.startsWith(ZU_Z_6)).map(({ bytes }) => bytes),
    ).toEqual([27_278, 25_686]);
    expect(sections.every((section) => section.bytes <= OUTLINE_BUDGET_BYTES)).toBe(true);
    expect(sections.reduce((sum, section) => sum + section.bytes, 0)).toBe(103_755);
    expect(getEnrichment(ctx).notice).toBe(
      `Document too large to return in full (103755 bytes). It is not divided into §/Artikel/Anlage sections, so the outline lists 29 entries for its own headings, in document order; an entry over the 40000-byte budget is cut at line breaks into parts named "<heading> (Part n of N)", which can open mid-sentence. Re-call ris_get_document with the same addressing plus sections:[…] naming entries from the outline — e.g. "${ZU_Z_6} (Part 1 of 2)", "${ZU_Z_6} (Part 2 of 2)", "Zu Z 13 (§§ 38a und 38b EU-JZG)".`,
    );
  });

  it('returns the notes on one amendment item by its heading', async () => {
    const { ctx, result } = await callTool(ERL_HTML, { ...ERL, sections: [ZU_Z_10] });

    expect(result.kind).toBe('full');
    expect(result.byte_size).toBe(1_280);
    expect(result.text).toBe(
      ERL_MARKDOWN.slice(
        ERL_MARKDOWN.indexOf(`## ${ZU_Z_10}`),
        ERL_MARKDOWN.indexOf('## Zu Z 11 ('),
      ),
    );
    expect(getEnrichment(ctx).notice).toBeUndefined();
  });

  it('returns both parts of the heading over the budget, which reassemble its entry', async () => {
    const { result } = await callTool(ERL_HTML, {
      ...ERL,
      sections: [`${ZU_Z_6} (Part 2 of 2)`, `${ZU_Z_6} (Part 1 of 2)`],
    });
    const start = ERL_MARKDOWN.indexOf(`## ${ZU_Z_6}`);
    expect(result.byte_size).toBe(52_964);
    expect(result.text).toBe(ERL_MARKDOWN.slice(start, ERL_MARKDOWN.indexOf('## Zu Artikel 2 (')));
  });

  // 0.6.2 cut the same text into Part 1 of 3 … Part 3 of 3; a name copied from that outline
  // returns the window it did.
  it('selects the window 0.6.2 listed as Part 2 of 3, naming the entries it overlaps', async () => {
    const { ctx, result } = await callTool(ERL_HTML, { ...ERL, sections: ['Part 2 of 3'] });

    expect(result.kind).toBe('full');
    expect(result.byte_size).toBe(34_710);
    expect(result.text).toBe(windowDocument(ERL_MARKDOWN, OUTLINE_BUDGET_BYTES)[1]?.text);
    expect(getEnrichment(ctx).notice).toBe(PART_2_OF_3);
  });

  it('answers a window name 0.6.2 never listed with the heading outline', async () => {
    const { ctx, result } = await callTool(ERL_HTML, { ...ERL, sections: ['Part 4 of 3'] });

    expect(result.kind).toBe('outline');
    expect(result.sections?.map((section) => section.name)).toEqual(ERL_ENTRIES);
    expect(getEnrichment(ctx).notice).toBe(
      'sections:[…] matched nothing — "Part 4 of 3" named no entry of this document. It is addressed as 29 entries for its own headings, in document order, since it is not divided into §/Artikel/Anlage sections and overflows the 40000-byte budget. Copy a name verbatim from sections and re-call ris_get_document with the same addressing — e.g. "Erläuterungen I. Allgemeiner Teil Allgemeines", "Verhältnis zu Rechtsvorschriften der Europäischen Union:", "Kompetenzgrundlage:".',
    );
  });

  it('names its heading entries beside a name that matches nothing', async () => {
    const { ctx, result } = await callTool(ERL_HTML, {
      ...ERL,
      sections: [ZU_Z_10, 'Artikel 77'],
    });
    expect(result.byte_size).toBe(1_280);
    expect(getEnrichment(ctx).notice).toContain(
      '"Artikel 77" named no entry of this document and was skipped. This document has 29 entries for its own headings, in document order, since it is not divided into §/Artikel/Anlage sections and overflows the 40000-byte budget;',
    );
  });

  it('serves the heading outline and a former window on both surfaces', async () => {
    serveRendition(ERL_HTML);
    const outline = await runToolContract(risGetDocument, ERL);
    const { sections } = outline.structuredContent as { sections: { name: string }[] };
    expect(sections.map((section) => section.name)).toEqual(ERL_ENTRIES);
    const text = readCommonMark(contentText(outline));
    expect(text).toContain('⟨strong⟩29 sections⟨/strong⟩ (retrieve by name):');
    for (const name of ERL_ENTRIES) expect(text).toContain(`⟨code_inline:${name}⟩ — `);
    expect(text).toContain(`⟨code_inline:${ZU_Z_10}⟩ — 1280 bytes`);

    const former = await runToolContract(risGetDocument, { ...ERL, sections: ['Part 2 of 3'] });
    const { notice, text: window } = former.structuredContent as { notice?: string; text?: string };
    expect(notice).toBe(PART_2_OF_3);
    expect(window).toBe(windowDocument(ERL_MARKDOWN, OUTLINE_BUDGET_BYTES)[1]?.text);
    const trailer = former.content[1];
    if (trailer?.type !== 'text') throw new Error('expected a text trailer in content[]');
    expect(readCommonMark(trailer.text)).toBe(
      ['⟨blockquote_open⟩', notice, '⟨blockquote_close⟩'].join('\n\n'),
    );
  });

  // A heading's text is the entry's name, so content[] writes each name as a code span sized
  // past its longest backtick run.
  it('writes a heading holding backticks as a code span they cannot end', async () => {
    const sentence = '<p>Die Bestimmung dient der Umsetzung der Richtlinie.</p>\n';
    const html = `<h2>Zu <code>Z</code> 1</h2>${sentence.repeat(500)}<h2>Zu Z 2</h2>${sentence.repeat(500)}`;
    serveRendition(html);
    const result = await runToolContract(risGetDocument, {
      document_number: 'BEGUT_X',
      application: 'Begut',
    });
    const { sections } = result.structuredContent as { sections: { name: string }[] };
    expect(sections.map((section) => section.name)).toEqual(['Zu `Z` 1', 'Zu Z 2']);
    expect(contentText(result)).toContain('- ``Zu `Z` 1`` — ');
    const text = readCommonMark(contentText(result));
    for (const { name } of sections) expect(text).toContain(`⟨code_inline:${name}⟩ — `);
  });
});

describe('segmentDocument — „…“ quotations', () => {
  const names = (markdown: string) => segmentDocument(markdown).map((section) => section.name);

  // Characterization: documents whose headings all sit outside quotations, quotes in their text
  // included (the RegV excerpt carries fifteen „…“ pairs), segment as they always have.
  it.each([
    [
      'the RegV excerpt',
      ARTIKEL_SECTIONS_HTML,
      [
        ['Artikel 1', 1675],
        ['Artikel 2', 1062],
        ['Artikel 3', 711],
      ],
    ],
    [
      'the BrKons excerpt',
      ABSATZ_LISTS_HTML,
      [
        ['Präambel', 69],
        ['§ 9', 6847],
      ],
    ],
  ] as const)('segments %s as before', (_label, html, expected) => {
    const { markdown: text } = toMarkdown(html, 'https://ogd.ris.bka.gv.at/Dokumente/X/Y/Y.html');
    expect(segmentDocument(text).map(({ name, bytes }) => [name, bytes])).toEqual(expected);
  });

  it('lists BGBLA_2012_I_51’s articles in document order, Artikel 2 opening at its heading', () => {
    const { markdown: text } = toMarkdown(
      B_VG_NOVELLE_HTML,
      'https://ogd.ris.bka.gv.at/Dokumente/BgblAuth/BGBLA_2012_I_51/BGBLA_2012_I_51.html',
    );
    const sections = segmentDocument(text);
    expect(sections.map((section) => section.name)).toEqual([
      'Präambel',
      ...Array.from({ length: 10 }, (_, i) => `Artikel ${i + 1}`),
    ]);
    expect(sections[2]?.text.startsWith('## Artikel 2')).toBe(true);
    expect(sections.map((section) => section.text).join('')).toBe(text);
  });

  it('keeps a heading inside a quotation in the section around it', () => {
    const text = [
      '## Artikel 1',
      '1. Die §§ 5 und 6 lauten:',
      '## „Überschrift',
      '### § 5.',
      'Text mit „innerem Zitat“ und weiter.',
      '### § 6.',
      'Ende.“',
      '## Artikel 2',
      'Text.',
    ].join('\n');
    expect(names(text)).toEqual(['Artikel 1', 'Artikel 2']);
  });

  // The outer quotation is still open when the two inner ones close, so §§ 1 and 2 stay quoted.
  it('counts nested quotations, three levels deep', () => {
    const text = [
      '## Artikel 1',
      '„Ebene 1 „Ebene 2 „Ebene 3“',
      '## § 1',
      'zurück in Ebene 2“',
      '## § 2',
      'zurück in Ebene 1“',
      '## § 3',
    ].join('\n');
    expect(names(text)).toEqual(['Artikel 1', 'Artikel 1 § 3']);
  });

  it('reads ‚…‘ only as text inside „…“, and never as a quotation of its own', () => {
    expect(names('## Artikel 1\n„Text ‚innen‘\n## § 1\nmehr“\n## § 2')).toEqual([
      'Artikel 1',
      'Artikel 1 § 2',
    ]);
    expect(names('## Artikel 1\n‚Text\n## § 1\nmehr‘\n## § 2')).toEqual([
      'Artikel 1',
      'Artikel 1 § 1',
      'Artikel 1 § 2',
    ]);
  });

  it('ignores straight quotes', () => {
    expect(names('## § 1\n"Text\n## § 2\nmehr"\n## § 3')).toEqual(['§ 1', '§ 2', '§ 3']);
  });

  it('lets an unterminated „ quote nothing, so the headings after it keep their sections', () => {
    expect(names('## § 1\nEr schrieb „offen\n## § 2\nText\n## § 3\nText')).toEqual([
      '§ 1',
      '§ 2',
      '§ 3',
    ]);
    // An inner quotation closes inside the unterminated one: only what it encloses is quoted.
    expect(names('## § 1\n„außen „innen\n## § 2\ninnen“\n## § 3\n## § 4')).toEqual([
      '§ 1',
      '§ 3',
      '§ 4',
    ]);
    // The “ closes the innermost open „, so a heading before that one keeps its section.
    expect(names('## § 1\n„außen\n## § 2\n„innen\n## § 3\ninnen“\n## § 4')).toEqual([
      '§ 1',
      '§ 2',
      '§ 4',
    ]);
  });

  it('ignores a “ that opens nothing, and a „ on the heading’s own line', () => {
    expect(
      names('## § 1\nEr sagte “so”.\n## § 2 „Begriff“\nText „Zitat\n## § 3\nEnde“\n## § 4'),
    ).toEqual(['§ 1', '§ 2', '§ 4']);
    // A stray “ quotes nothing before it either, a heading past the document's start included.
    expect(names('Vorspann\n## § 1\nEr sagte “so”.\n## § 2')).toEqual(['Präambel', '§ 1', '§ 2']);
  });
});

describe('segmentDocument — repeated and indented headings (#112)', () => {
  const names = (markdown: string) => segmentDocument(markdown).map((section) => section.name);

  it.each([
    ['a twin continues the entry it repeats', '## § 1\nDE\n## § 1\nEN\n## § 2\nDE', ['§ 1', '§ 2']],
    // ERV_1984_448 prints § 23 four times in a row.
    [
      'a run of any length is one entry',
      '## § 23\na\n## § 23\nb\n## § 23\nc\n## § 23\nd',
      ['§ 23'],
    ],
    [
      'a repeat further apart takes [2]',
      '## § 1\na\n## § 2\nb\n## § 1\nc\n## § 1\nd\n## § 2\ne',
      ['§ 1', '§ 2', '§ 1 [2]', '§ 2 [2]'],
    ],
    [
      'each later repeat takes the next number',
      '## § 1\n## § 2\n## § 1\n## § 2\n## § 1',
      ['§ 1', '§ 2', '§ 1 [2]', '§ 2 [2]', '§ 1 [3]'],
    ],
    [
      'the qualified name is what repeats',
      '## Artikel 1\n## § 1\n## § 1\n## Artikel 2\n## § 1\n## § 1',
      ['Artikel 1', 'Artikel 1 § 1', 'Artikel 2', 'Artikel 2 § 1'],
    ],
    [
      'a quoted heading between twins does not part them',
      '## § 1\nDE „Text\n## § 5\nzitiert“\n## § 1\nEN',
      ['§ 1'],
    ],
    [
      'the first heading pair after a preamble',
      'Titel\n## § 1\nDE\n## § 1\nEN',
      ['Präambel', '§ 1'],
    ],
  ])('%s', (_label, markdown, expected) => {
    expect(names(markdown)).toEqual(expected);
    // Merged or not, the entries are the text.
    expect(
      segmentDocument(markdown)
        .map((section) => section.text)
        .join(''),
    ).toBe(markdown);
  });

  it('keeps a merged entry’s text and size as the sum of its halves', () => {
    const markdown = '## § 1\nDeutsch\n## § 1\nEnglish\n## § 2\nzwei';
    expect(segmentDocument(markdown).map(({ name, text, bytes }) => [name, text, bytes])).toEqual([
      ['§ 1', '## § 1\nDeutsch\n## § 1\nEnglish\n', 32],
      ['§ 2', '## § 2\nzwei', 12],
    ]);
  });

  it('opens an entry at a heading indented up to three spaces, its indentation included', () => {
    const markdown = 'Vorspann\n ## § 1\neins\n  ### § 2\nzwei\n   # Anlage 1\ndrei';
    expect(segmentDocument(markdown).map(({ name, text }) => [name, text])).toEqual([
      ['Präambel', 'Vorspann\n'],
      ['§ 1', ' ## § 1\neins\n'],
      ['§ 2', '  ### § 2\nzwei\n'],
      ['Anlage 1', '   # Anlage 1\ndrei'],
    ]);
  });

  // Four spaces open an indented code block, and a tab counts as four.
  it.each([
    ['four spaces', '## § 1\neins\n    ## § 2\nzwei'],
    ['a tab', '## § 1\neins\n\t## § 2\nzwei'],
  ])('reads no heading behind %s', (_label, markdown) => {
    expect(names(`Vorspann\n${markdown}`)).toEqual(['Präambel', '§ 1']);
  });

  it('merges an indented heading with the twin it repeats', () => {
    expect(names('## § 7\nDE\n## § 7\nEN\n ### § 7a.\nDE\n### § 7a.\nEN\n## § 8')).toEqual([
      '§ 7',
      '§ 7a',
      '§ 8',
    ]);
  });
});

// Statutory text writes a § or Artikel heading as the marker alone, or the marker and a period
// or a quoted title; notes on a law name a provision and go on (#117).
describe('segmentDocument — the heading-shape rule (#117)', () => {
  const names = (markdown: string) => segmentDocument(markdown).map((section) => section.name);

  it.each([
    [
      'a marker that ends its line',
      '## § 1\neins\n### Artikel 2\nzwei\n## Art. 3\ndrei',
      ['§ 1', 'Artikel 2', 'Art. 3'],
    ],
    [
      'a marker and a period',
      '## § 5a.\neins\n## § 12 a.\nzwei\n## Artikel IV.\ndrei',
      ['§ 5a', '§ 12 a', 'Artikel IV'],
    ],
    [
      'a marker and a quotation mark',
      '## § 1 „Begriff“\neins\n## § 2 "Ziel"\nzwei\n## § 3 “Zweck”\ndrei',
      ['§ 1', '§ 2', '§ 3'],
    ],
    [
      'a marker behind trailing blanks or a closing # run',
      '## § 1   \neins\n## § 2 ##\nzwei',
      ['§ 1', '§ 2'],
    ],
    [
      'an Anlage, with its title or without',
      '## Anlage 1 Formular\neins\n## Anlage\nzwei',
      ['Anlage 1', 'Anlage'],
    ],
  ])('counts %s', (_label, markdown, expected) => {
    expect(names(markdown)).toEqual(expected);
  });

  // `Art. 33 B` and `§ 12 A` are what the marker pattern read from these before the rule.
  it.each([
    ['a word after the marker', '## Art. 33 Betrieb des Systems\n'],
    ['an Absatz after the marker', '## § 12 Abs. 6:\n'],
    ['a parenthesis after the marker', '## Artikel 2 (Änderung des ABGB)\n'],
  ])('leaves a heading with %s in the section before it', (_label, heading) => {
    const markdown = `## § 1\neins\n${heading}Anmerkung\n## § 2\nzwei`;
    expect(names(markdown)).toEqual(['§ 1', '§ 2']);
    expect(segmentDocument(markdown)[0]?.text).toBe(`## § 1\neins\n${heading}Anmerkung\n`);
  });
});

// Over the budget, a markdown rendition with fewer than two §/Artikel/Anlage entries and at least
// two headings of its own is addressed by those headings (#117).
describe('addressableSections — a document’s own headings (#117)', () => {
  /** Notes of at least `bytes` UTF-8 bytes, one 36-byte sentence per line. */
  const notes = (bytes: number) =>
    'Die Bestimmung dient der Umsetzung.\n'.repeat(Math.ceil(bytes / 36));
  const roster = (markdown: string) =>
    addressableSections(markdown, 'markdown').map(({ kind, name }) => [kind, name]);
  const headings = (...names: string[]) => names.map((name) => ['heading', name]);

  it('lists the preamble, then one entry per heading, in document order', () => {
    const markdown = `Titel des Entwurfs\n# Zu Z 2\n${notes(24_000)}## Allgemeines\n${notes(24_000)}`;
    const entries = addressableSections(markdown, 'markdown');
    expect(entries.map(({ kind, name }) => [kind, name])).toEqual(
      headings('Präambel', 'Zu Z 2', 'Allgemeines'),
    );
    expect(entries[1]?.text.startsWith('# Zu Z 2\n')).toBe(true);
    expect(entries.map((entry) => entry.text).join('')).toBe(markdown);
  });

  it.each([
    [
      'a heading inside a „…“ quotation stays in the entry quoting it',
      `# Zu Z 1\nDer Abs. 2 lautet:\n„\n## Neue Überschrift\nText“\n${notes(24_000)}# Zu Z 2\n${notes(24_000)}`,
      ['Zu Z 1', 'Zu Z 2'],
    ],
    // An amending gazette opens each quoted replacement on its first heading's line
    // (`## „Notifizierung …`, BGBLA_2015_I_129), so that heading is quoted text too.
    [
      'a heading whose own line opens the quotation stays in the entry quoting it',
      `# Zu Z 1\n11. Nach § 7 wird folgender § 7a samt Überschrift eingefügt:\n## „Notifizierung\n### § 7a.\nText.“\n12. § 10 lautet:\n### „§ 10.\nText.“\n${notes(24_000)}# Zu Z 2\n${notes(24_000)}`,
      ['Zu Z 1', 'Zu Z 2'],
    ],
    [
      'a heading with multiple blanks before „ opening a multi-line quotation stays quoted',
      `# Zu Z 1\n##   „Notifizierung\nText.“\n${notes(24_000)}#   „Begriff“\n${notes(24_000)}`,
      ['Zu Z 1', '„Begriff“'],
    ],
    [
      'a heading quoting a phrase that closes on its own line opens an entry',
      `# „Begriff“\n${notes(24_000)}# Zu Z 2\n${notes(24_000)}`,
      ['„Begriff“', 'Zu Z 2'],
    ],
    [
      'a heading repeating the one before continues its entry',
      `# Zu Z 1\nDE\n# Zu Z 1\nEN\n${notes(24_000)}# Zu Z 2\n${notes(24_000)}`,
      ['Zu Z 1', 'Zu Z 2'],
    ],
    [
      'a name repeated apart takes the first number no other entry carries',
      `# Allgemeines\n${notes(12_000)}# Kosten\n${notes(12_000)}# Allgemeines\n${notes(12_000)}# Allgemeines [2]\n${notes(12_000)}`,
      ['Allgemeines', 'Kosten', 'Allgemeines [3]', 'Allgemeines [2]'],
    ],
    [
      'a pre-existing suffixed heading that itself repeats numbers independently without colliding',
      `# A\n${notes(10_000)}# A [2]\n${notes(10_000)}# A\n${notes(10_000)}# A [2]\n${notes(10_000)}`,
      ['A', 'A [2]', 'A [3]', 'A [2] [2]'],
    ],
    [
      'leading-zero and [1] headings never block [2] on a repeated base name',
      `# A\n${notes(12_000)}# A [02]\n${notes(12_000)}# A [1]\n${notes(12_000)}# A\n${notes(12_000)}`,
      ['A', 'A [02]', 'A [1]', 'A [2]'],
    ],
    [
      'a heading named Präambel after a preamble is numbered',
      `Vorspann\n# Präambel\n${notes(24_000)}# Zu Z 1\n${notes(24_000)}`,
      ['Präambel', 'Präambel [2]', 'Zu Z 1'],
    ],
    [
      'an empty heading opens no entry',
      `# Zu Z 1\n${notes(24_000)}#\n##   \n## \t ##\n## \u00A0\n## ##\nweiter\n# Zu Z 2\n${notes(24_000)}`,
      ['Zu Z 1', 'Zu Z 2'],
    ],
    [
      'CRLF, CR, and Unicode line separators bound ATX headings identically to LF',
      `# Zu Z 1\r\n#\r## ##\r\n${notes(24_000)}## Zu Z 2\u2028Text\u2029### Zu Z 3 ##\r\n${notes(24_000)}`,
      ['Zu Z 1', 'Zu Z 2', 'Zu Z 3'],
    ],
    [
      'a closing # run is no part of the name',
      `# Zu Z 1 ##\n${notes(24_000)}## Zu Z 2 #  \n${notes(24_000)}### Zu Z 3#\nEnde`,
      ['Zu Z 1', 'Zu Z 2', 'Zu Z 3#'],
    ],
    [
      'a heading indented up to three spaces opens an entry, four spaces none',
      `Vorspann\n # Text\n${notes(24_000)}   ## Begründung\n${notes(24_000)}    # Kein Titel\nEnde\n`,
      ['Präambel', 'Text', 'Begründung'],
    ],
    [
      'a notes heading opening with a marker is named by its text',
      `## Art. 33 Betrieb des Systems\n${notes(24_000)}## § 12 Abs. 6:\n${notes(24_000)}`,
      ['Art. 33 Betrieb des Systems', '§ 12 Abs. 6:'],
    ],
    [
      'one § with no text before it is one heading among them',
      `## § 1\n${notes(24_000)}## Begründung\n${notes(24_000)}`,
      ['§ 1', 'Begründung'],
    ],
  ])('%s', (_label, markdown, expected) => {
    expect(roster(markdown)).toEqual(headings(...expected));
    // A heading opening no entry stays in the text of the entry before it.
    expect(
      addressableSections(markdown, 'markdown')
        .map((entry) => entry.text)
        .join(''),
    ).toBe(markdown);
  });

  it('cuts an entry over the budget into parts named after its heading', () => {
    const markdown = `# Zu Z 1\n${notes(90_000)}# Zu Z 2\n${notes(1_000)}`;
    const entries = addressableSections(markdown, 'markdown');
    expect(entries.map(({ kind, name }) => [kind, name])).toEqual(
      headings('Zu Z 1 (Part 1 of 3)', 'Zu Z 1 (Part 2 of 3)', 'Zu Z 1 (Part 3 of 3)', 'Zu Z 2'),
    );
    expect(entries[0]?.text.startsWith('# Zu Z 1\n')).toBe(true);
    expect(entries.every((entry) => entry.bytes <= OUTLINE_BUDGET_BYTES)).toBe(true);
    expect(entries.map((entry) => entry.text).join('')).toBe(markdown);
  });

  it('keeps a §/Artikel/Anlage roster where two such entries remain, splitting oversized § 1 into parts', () => {
    const markdown = `## § 1\n${notes(24_000)}## Begründung\n${notes(24_000)}## § 2\n${notes(1_000)}`;
    expect(roster(markdown)).toEqual([
      ['section', '§ 1 (Part 1 of 2)'],
      ['section', '§ 1 (Part 2 of 2)'],
      ['section', '§ 2'],
    ]);
  });

  // A consolidated treaty is often a preamble and one Anlage holding the whole text. It stays a
  // section roster (not a document-level heading roster where `Anlage` would become an 11 B stub),
  // splits the oversized Anlage into its inner headings (folding the header-only prefix), and
  // still resolves `Anlage` via parent-name compatibility (#117, #121).
  it('keeps one Anlage and its preamble as a section roster, splitting oversized Anlage by its inner headings while resolving Anlage whole', () => {
    const markdown = `## Kurztitel\nAbkommen\n## Text\nPräambel\n## Anlage\n### Teil 1\n${notes(24_000)}### Teil 2\n${notes(24_000)}`;
    expect(roster(markdown)).toEqual([
      ['section', 'Präambel'],
      ['section', 'Anlage — Teil 1'],
      ['section', 'Anlage — Teil 2'],
    ]);
    const selection = selectDocumentSections(markdown, ['Anlage'], 'markdown');
    expect(selection.text).toBe(markdown.slice(markdown.indexOf('## Anlage')));
    expect(selection.split).toEqual([
      { name: 'Anlage', entries: ['Anlage — Teil 1', 'Anlage — Teil 2'] },
    ]);
    expect(selection.former).toEqual([]);
  });

  // Characterization: the shapes the heading roster does not reach keep what they had, with
  // oversized sections split into parts (#121).
  it.each([
    [
      'a single heading over the budget',
      `# Zu Z 1\n${notes(90_000)}`,
      ['Part 1 of 3', 'Part 2 of 3', 'Part 3 of 3'].map((name) => ['window', name]),
    ],
    ['headings under the budget', '# Zu Z 1\nkurz\n# Zu Z 2\nkurz', []],
    [
      'one § and a preamble under the budget',
      'Titel\n## § 1\nText\n## Begründung\nText',
      [
        ['section', 'Präambel'],
        ['section', '§ 1'],
      ],
    ],
    [
      'one § and a preamble over the budget',
      `Titel\n## § 1\n${notes(24_000)}## Begründung\n${notes(24_000)}`,
      [
        ['section', 'Präambel'],
        ['section', '§ 1 (Part 1 of 2)'],
        ['section', '§ 1 (Part 2 of 2)'],
      ],
    ],
  ])('keeps %s as expected', (_label, markdown, expected) => {
    expect(roster(markdown)).toEqual(expected);
  });

  it('never addresses a raw rendition by its headings', () => {
    const markdown = `# Zu Z 1\n${notes(24_000)}# Zu Z 2\n${notes(24_000)}`;
    expect(addressableSections(markdown, 'html')).toEqual([]);
    expect(addressableSections(markdown, 'xml')).toEqual([]);
  });
});

// Oversized §/Artikel/Anlage sections (> 40,000 B) expand in the roster by their own unquoted
// inner headings or by byte windows, while segmentDocument stays pure and under-budget rosters
// stay untouched (#121).
describe('addressableSections & selectDocumentSections — oversized section splitting (#121)', () => {
  const filler = (bytes: number) =>
    'Die Bestimmung dient der Umsetzung.\n'.repeat(Math.ceil(bytes / 36));

  // Characterization: an under-budget section roster keeps exact names, largest-first order, and
  // unsplit notices.
  it('leaves under-budget section rosters unchanged in names, order, and notices', async () => {
    const html = [
      '<h2>Artikel 1</h2><p>Kurz</p>',
      `<h2>Artikel 2</h2><p>${'Satz mit Text. '.repeat(200)}</p>`,
      '<h2>Artikel 3</h2><h3>Untertitel A</h3><p>Alpha</p><h3>Untertitel B</h3><p>Beta</p>',
    ].join('\n');
    const { ctx, result } = await callTool(html, {
      document_number: 'NOR40262691',
      application: 'BrKons',
      sections: ['Artikel 99'],
    });
    expect(result.kind).toBe('outline');
    expect(result.sections?.map((section) => section.name)).toEqual([
      'Artikel 2',
      'Artikel 3',
      'Artikel 1',
    ]);
    const notice = getEnrichment(ctx).notice as string;
    expect(notice).toBe(
      'sections:[…] matched nothing — "Artikel 99" named no section of this document, so the outline below is a selector mismatch, not a size overflow. Copy a name verbatim from sections and re-call ris_get_document with the same addressing — e.g. "Artikel 2", "Artikel 3", "Artikel 1".',
    );
  });

  it('splits an oversized section by inner headings, folding a header-only prefix into the first sub-entry', () => {
    const markdown = [
      '## Kurztitel\nKliBG\n',
      '## Anlage\n\n',
      `## Kategorisierung\n${filler(90_000)}`,
      '# Zuletzt aktualisiert am\n2026-01-01\n',
      '# Gesetzesnummer\n20012345\n',
    ].join('');

    // segmentDocument stays pure: two unsplit sections.
    expect(segmentDocument(markdown).map((section) => section.name)).toEqual([
      'Präambel',
      'Anlage',
    ]);

    const entries = addressableSections(markdown, 'markdown');
    expect(entries.map((entry) => entry.kind)).toEqual(entries.map(() => 'section'));
    expect(entries.map((entry) => entry.name)).toEqual([
      'Präambel',
      'Anlage — Kategorisierung (Part 1 of 3)',
      'Anlage — Kategorisierung (Part 2 of 3)',
      'Anlage — Kategorisierung (Part 3 of 3)',
      'Anlage — Zuletzt aktualisiert am',
      'Anlage — Gesetzesnummer',
    ]);
    // Header-only prefix (`## Anlage\n\n`) folded into the first sub-entry — no stub Vorspann.
    expect(entries[1]?.text.startsWith('## Anlage\n\n## Kategorisierung\n')).toBe(true);
    expect(entries.every((entry) => entry.bytes <= OUTLINE_BUDGET_BYTES)).toBe(true);
    expect(entries.map((entry) => entry.text).join('')).toBe(markdown);
    expect(entries.reduce((sum, entry) => sum + entry.bytes, 0)).toBe(
      new TextEncoder().encode(markdown).length,
    );
  });

  it('emits <section> — Vorspann when non-whitespace body text precedes the first inner heading, and windows an oversized Vorspann', () => {
    const shortVorspann = [
      'Präambeltext\n',
      '## Anlage\nEinleitungstext zur Anlage.\n\n',
      `## ERLÄUTERUNGEN\n${filler(22_000)}`,
      `## Anlage\n${filler(22_000)}`,
    ].join('');

    const shortEntries = addressableSections(shortVorspann, 'markdown');
    expect(shortEntries.map((entry) => entry.name)).toEqual([
      'Präambel',
      'Anlage — Vorspann',
      'Anlage — ERLÄUTERUNGEN',
      'Anlage — Anlage',
    ]);
    expect(shortEntries[1]?.text).toBe('## Anlage\nEinleitungstext zur Anlage.\n\n');
    expect(shortEntries.map((entry) => entry.text).join('')).toBe(shortVorspann);

    // Oversized Vorspann (> 40,000 B) is windowed into `(Part n of N)` too.
    const bigVorspann = [
      'Präambeltext\n',
      `## Anlage\n${filler(50_000)}`,
      '## Abschnitt A\nText A\n',
      '## Abschnitt B\nText B\n',
    ].join('');
    const bigEntries = addressableSections(bigVorspann, 'markdown');
    expect(bigEntries.map((entry) => entry.name)).toEqual([
      'Präambel',
      'Anlage — Vorspann (Part 1 of 2)',
      'Anlage — Vorspann (Part 2 of 2)',
      'Anlage — Abschnitt A',
      'Anlage — Abschnitt B',
    ]);
    expect(bigEntries.every((entry) => entry.bytes <= OUTLINE_BUDGET_BYTES)).toBe(true);
    expect(bigEntries.map((entry) => entry.text).join('')).toBe(bigVorspann);
  });

  it('merges adjacent duplicate inner headings and disambiguates non-adjacent repeats with [n]', () => {
    const markdown = [
      'Vorspann\n',
      '## Anlage\n\n',
      '### Tabelle\nDE\n### Tabelle\nEN\n',
      `### Abschnitt\n${filler(24_000)}`,
      `### Tabelle\n${filler(24_000)}`,
      '### Tabelle [2]\nBereits nummeriert\n',
    ].join('');

    const entries = addressableSections(markdown, 'markdown');
    expect(entries.map((entry) => entry.name)).toEqual([
      'Präambel',
      'Anlage — Tabelle',
      'Anlage — Abschnitt',
      'Anlage — Tabelle [3]',
      'Anlage — Tabelle [2]',
    ]);
    expect(entries.map((entry) => entry.text).join('')).toBe(markdown);
  });

  it('splits an oversized Präambel by its own headings (including at offset 0) or windows it', () => {
    const headingAtZero = [
      `## Vorbemerkung\n${filler(25_000)}`,
      `## Allgemeines\n${filler(25_000)}`,
      '## § 1\nKurz\n',
    ].join('');
    const entriesAtZero = addressableSections(headingAtZero, 'markdown');
    expect(entriesAtZero.map((entry) => entry.name)).toEqual([
      'Präambel — Vorbemerkung',
      'Präambel — Allgemeines',
      '§ 1',
    ]);
    expect(entriesAtZero.map((entry) => entry.text).join('')).toBe(headingAtZero);

    const withLead = `Einleitung\n${headingAtZero}`;
    const entriesWithLead = addressableSections(withLead, 'markdown');
    expect(entriesWithLead.map((entry) => entry.name)).toEqual([
      'Präambel — Vorspann',
      'Präambel — Vorbemerkung',
      'Präambel — Allgemeines',
      '§ 1',
    ]);
    expect(entriesWithLead.map((entry) => entry.text).join('')).toBe(withLead);

    const noInnerHeadings = `${filler(50_000)}## § 1\nKurz\n`;
    const windowedPreamble = addressableSections(noInnerHeadings, 'markdown');
    expect(windowedPreamble.map((entry) => entry.name)).toEqual([
      'Präambel (Part 1 of 2)',
      'Präambel (Part 2 of 2)',
      '§ 1',
    ]);
    expect(windowedPreamble.map((entry) => entry.text).join('')).toBe(noInnerHeadings);
  });

  it('windows an oversized section directly when it has < 2 unquoted inner headings or comes from PDF', () => {
    // Only quoted headings inside Artikel 2 → direct byte-window fallback.
    const quotedOnly = [
      '## Artikel 1\nKurz\n',
      `## Artikel 2\n${filler(45_000)}„\n## Überschrift 1\n### § 1.\nText\n## Überschrift 2\nText“\n${filler(45_000)}`,
      '## Artikel 3\nKurz\n',
    ].join('');
    const entries = addressableSections(quotedOnly, 'markdown');
    expect(entries.map((entry) => entry.name)).toEqual([
      'Artikel 1',
      'Artikel 2 (Part 1 of 3)',
      'Artikel 2 (Part 2 of 3)',
      'Artikel 2 (Part 3 of 3)',
      'Artikel 3',
    ]);
    expect(entries.every((entry) => entry.bytes <= OUTLINE_BUDGET_BYTES)).toBe(true);
    expect(entries.map((entry) => entry.text).join('')).toBe(quotedOnly);

    // PDF-extracted text never treats `#` lines as inner markdown headings.
    const pdfText = [
      '## Artikel 1\nKurz\n',
      `## Artikel 2\n### Teil A\n${filler(25_000)}### Teil B\n${filler(25_000)}`,
    ].join('');
    const pdfEntries = addressableSections(pdfText, 'markdown', 'pdf');
    expect(pdfEntries.map((entry) => entry.name)).toEqual([
      'Artikel 1',
      'Artikel 2 (Part 1 of 2)',
      'Artikel 2 (Part 2 of 2)',
    ]);
    expect(pdfEntries.map((entry) => entry.text).join('')).toBe(pdfText);
  });

  it('keeps top-level sections ordered largest-first while grouping split sub-entries in document order', () => {
    const markdown = [
      `## Artikel 1\n${filler(5_000)}`,
      `## Artikel 2\nEinleitung\n\n### Kurz\nText\n### Mittel\n${filler(25_000)}### Lang\n${filler(25_000)}`,
      `## Artikel 3\n${filler(15_000)}`,
    ].join('');

    const roster = addressableSections(markdown, 'markdown');
    const decision = outlineDocument(markdown, roster, () => 'notice');
    expect(decision.kind).toBe('outline');
    if (decision.kind !== 'outline') throw new Error('expected outline');

    const expectedOrder = [
      'Artikel 2 — Vorspann',
      'Artikel 2 — Kurz',
      'Artikel 2 — Mittel',
      'Artikel 2 — Lang',
      'Artikel 3',
      'Artikel 1',
    ];
    expect(decision.sections.map((section) => section.name)).toEqual(expectedOrder);

    const selection = selectDocumentSections(markdown, ['Artikel 99'], 'markdown');
    expect(selection.available.map((section) => section.name)).toEqual(expectedOrder);
    expect(
      selection.available.every((entry) => Object.keys(entry).sort().join(',') === 'bytes,name'),
    ).toBe(true);
  });

  it('resolves unsplit parent names (incl. indented, [n]-numbered, and bilingual) before formerEntries/quotedSpans without duplicating bytes', () => {
    // Indented, bilingual, and [2]-numbered oversized sections.
    const markdown = [
      ` ## Artikel 1\nDE-Einleitung\n ## Artikel 1\nEN-Intro\n### Teil A\n${filler(24_000)}### Teil B\n${filler(24_000)}`,
      '## Artikel 2\nKurz\n',
      `## Artikel 1\n${filler(45_000)}`,
    ].join('');

    const roster = addressableSections(markdown, 'markdown');
    expect(roster.map((entry) => entry.name)).toEqual([
      'Artikel 1 — Vorspann',
      'Artikel 1 — Artikel 1',
      'Artikel 1 — Teil A',
      'Artikel 1 — Teil B',
      'Artikel 2',
      'Artikel 1 [2] (Part 1 of 2)',
      'Artikel 1 [2] (Part 2 of 2)',
    ]);

    // Indented bilingual parent resolves to the FULL bilingual Artikel 1 (not 0.6.2's half).
    const parent1 = selectDocumentSections(markdown, ['Artikel 1'], 'markdown');
    expect(parent1.text).toBe(markdown.slice(0, markdown.indexOf('## Artikel 2')));
    expect(parent1.former).toEqual([]);
    expect(parent1.unmatched).toEqual([]);

    // [2]-numbered parent resolves before formerEntries.
    const parent2 = selectDocumentSections(markdown, ['Artikel 1 [2]'], 'markdown');
    expect(parent2.text).toBe(markdown.slice(markdown.lastIndexOf('## Artikel 1')));
    expect(parent2.former).toEqual([]);
    expect(parent2.unmatched).toEqual([]);

    // Requesting parent + one of its sub-entries emits each byte once.
    const combined = selectDocumentSections(
      markdown,
      ['Artikel 1 — Teil B', 'Artikel 1'],
      'markdown',
    );
    expect(combined.text).toBe(parent1.text);
    expect(combined.unmatched).toEqual([]);
  });

  it('emits split disclosure and parent-name notice identically on structuredContent and content[]', async () => {
    const html = [
      '<h2>Artikel 1</h2><p>Kurz</p>',
      `<h2>Artikel 2</h2><p>Vorspann-Text</p><h3>Abschnitt A</h3><p>${'Satz eins.\n'.repeat(2500)}</p><h3>Abschnitt B</h3><p>${'Satz zwei.\n'.repeat(2500)}</p>`,
    ].join('\n');

    serveRendition(html);
    const outline = await runToolContract(risGetDocument, {
      document_number: 'NOR40262691',
      application: 'BrKons',
    });
    const outlineSc = outline.structuredContent as {
      kind: string;
      notice?: string;
      sections?: { bytes: number; name: string }[];
    };
    expect(outlineSc.kind).toBe('outline');
    expect(outlineSc.sections?.map((s) => s.name)).toEqual([
      'Artikel 2 — Vorspann',
      'Artikel 2 — Abschnitt A',
      'Artikel 2 — Abschnitt B',
      'Artikel 1',
    ]);
    expect(outlineSc.notice).toContain('split by their own headings');
    const outlineText = readCommonMark(contentText(outline));
    expect(outlineText).toContain('Artikel 2 — Abschnitt A');

    // Re-call with unsplit parent name returns full unsplit section + notice naming sub-entries.
    serveRendition(html);
    const parentCall = await runToolContract(risGetDocument, {
      document_number: 'NOR40262691',
      application: 'BrKons',
      sections: ['Artikel 2'],
    });
    const parentSc = parentCall.structuredContent as {
      kind: string;
      notice?: string;
      text?: string;
    };
    expect(parentSc.kind).toBe('full');
    expect(parentSc.text).toContain('Vorspann-Text');
    expect(parentSc.text).toContain('Satz eins.');
    expect(parentSc.text).toContain('Satz zwei.');
    expect(parentSc.notice).toContain('"Artikel 2"');
    expect(parentSc.notice).toContain('"Artikel 2 — Vorspann"');
    expect(parentSc.notice).toContain('"Artikel 2 — Abschnitt A"');
    expect(parentSc.notice).toContain('"Artikel 2 — Abschnitt B"');
    const trailer = parentCall.content[1];
    if (trailer?.type !== 'text') throw new Error('expected a text trailer in content[]');
    expect(readCommonMark(trailer.text)).toBe(
      ['⟨blockquote_open⟩', parentSc.notice, '⟨blockquote_close⟩'].join('\n\n'),
    );
  });
});

// The names an outline gave quoted headings before quotations were read, and the passage each
// spans: to the next heading, quoted or not, or to the “ closing the innermost quotation open at
// the heading, whichever comes first.
describe('quotedHeadings', () => {
  const spans = (markdown: string) =>
    quotedHeadings(markdown).map(({ name, start, end }) => [name, markdown.slice(start, end)]);

  it('names each quoted heading as if nothing were quoted, the article before it included', () => {
    const markdown = [
      '## Artikel 1',
      '1. Art. 7 und § 5 lauten:',
      '„',
      '### Artikel 7',
      'sieben',
      '### § 5',
      'fünf“',
      '### § 6',
      'eigener sechster',
    ].join('\n');
    // § 5 sits under the quoted Artikel 7, as 0.6.1 read it; the unquoted § 6 is no quoted heading.
    expect(spans(markdown)).toEqual([
      ['Artikel 7', '### Artikel 7\nsieben\n'],
      ['Artikel 7 § 5', '### § 5\nfünf'],
    ]);
  });

  it('ends a passage at the innermost quotation open at its heading', () => {
    const markdown = [
      '## Artikel 1',
      '„außen',
      '„innen',
      '### § 2',
      'zwei“',
      'weiter',
      '### § 3',
      'drei „Zitat“ mehr',
      '“',
      '## Artikel 2',
    ].join('\n');
    expect(spans(markdown)).toEqual([
      ['Artikel 1 § 2', '### § 2\nzwei'],
      ['Artikel 1 § 3', '### § 3\ndrei „Zitat“ mehr\n'],
    ]);
  });

  it('suffixes a repeated name as 0.6.1 did, and lists no heading an unclosed „ precedes', () => {
    const markdown =
      '## Artikel 1\n„\n### § 1\neins\n### § 1\nnoch eins“\nText „offen\n### § 9\nneun';
    expect(spans(markdown)).toEqual([
      ['Artikel 1 § 1', '### § 1\neins\n'],
      ['Artikel 1 § 1 (2)', '### § 1\nnoch eins'],
    ]);
  });

  it('lists nothing for a document with no quoted heading', () => {
    expect(quotedHeadings('## § 1\nText „Zitat“\n## § 2\nText')).toEqual([]);
    expect(quotedHeadings('kein Titel')).toEqual([]);
  });

  // 0.6.1 read no indented heading, so one neither names a quoted heading nor ends its passage.
  it('reads the headings 0.6.1 read, an indented one not among them', () => {
    const markdown = '## Artikel 1\n„\n ### Artikel 7\nsieben\n### § 5\nfünf\n ### § 6\nsechs“';
    expect(spans(markdown)).toEqual([['Artikel 1 § 5', '### § 5\nfünf\n ### § 6\nsechs']]);
  });
});

describe('risGetDocument — raw html/xml output budget (#36)', () => {
  const encoder = new TextEncoder();
  const CONTENT_URLS = {
    xml: 'https://ogd.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40262691/NOR40262691.xml',
    html: 'https://ogd.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40262691/NOR40262691.html',
    pdf: 'https://ogd.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40262691/NOR40262691.pdf',
    rtf: 'https://ogd.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40262691/NOR40262691.rtf',
  };

  /**
   * A raw rendition of exactly `bytes` UTF-8 bytes. It carries multi-byte characters, so its
   * UTF-16 length and its byte size differ — the budget is measured on byte_size.
   */
  function rawOfBytes(format: 'html' | 'xml', bytes: number): string {
    const head =
      format === 'html'
        ? '<!DOCTYPE html><html><head><style>.grüße { width: 100% }</style></head><body><p>'
        : '<?xml version="1.0" encoding="utf-8"?><risdok><p>Übergangsbestimmung ';
    const tail = format === 'html' ? '</p></body></html>' : '</p></risdok>';
    const pad = bytes - encoder.encode(head + tail).length;
    const text = `${head}${'x'.repeat(pad)}${tail}`;
    expect(encoder.encode(text).length).toBe(bytes);
    return text;
  }

  /** Run the tool end to end, both surfaces, against canned rendition text. */
  function call(text: string, input: Record<string, unknown>) {
    fetchDocumentContent.mockResolvedValue({ text, byteSize: text.length, url: 'https://x' });
    return runToolContract(risGetDocument, {
      document_number: 'NOR40262691',
      application: 'BrKons',
      ...input,
    });
  }

  it.each(['html', 'xml'] as const)(
    'returns a %s rendition of exactly 40,000 bytes whole, fenced in content[]',
    async (format) => {
      const text = rawOfBytes(format, OUTLINE_BUDGET_BYTES);
      const result = await call(text, { format });

      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ kind: 'full', text, byte_size: 40_000 });
      expect(result.structuredContent).not.toHaveProperty('truncated');
      expect(
        contentText(result).endsWith(`\n\n${markdown().codeBlock(text, format).build()}`),
      ).toBe(true);
    },
  );

  it.each(['html', 'xml'] as const)(
    'returns a %s rendition of 40,001 bytes as kind: link, with no text on either surface',
    async (format) => {
      const text = rawOfBytes(format, OUTLINE_BUDGET_BYTES + 1);
      const result = await call(text, { format });

      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toEqual({
        application: 'BrKons',
        binding_status: 'consolidated_informational',
        byte_size: 40_001,
        content_urls: CONTENT_URLS,
        document_number: 'NOR40262691',
        format,
        kind: 'link',
        notice: expect.any(String),
        truncated: true,
      });
      const content = contentText(result);
      expect(content).not.toContain('x'.repeat(64));
      expect(content).not.toContain(text.slice(0, 30));
      expect(content).toContain(CONTENT_URLS[format]);
    },
  );

  it.each(['html', 'xml'] as const)(
    'points a %s link result at the whole artifact and at format: "markdown"',
    async (format) => {
      const result = await call(rawOfBytes(format, 90_119), { format });
      const { notice } = result.structuredContent as { notice: string };

      expect(notice).toContain(`content_urls.${format}`);
      expect(notice).toContain(CONTENT_URLS[format]);
      expect(notice).toContain('format: "markdown"');
      expect(notice).toContain('90119 bytes');
      const content = contentText(result);
      expect(content).toContain(notice);
      // The Size line describes the arm it renders — there is no outline below a link.
      const sizeLine = content.split('\n').find((line) => line.startsWith('**Size:**')) ?? '';
      expect(sizeLine).toContain('90119 bytes');
      expect(sizeLine).toContain(`content_urls.${format}`);
      expect(sizeLine).not.toContain('outline');
    },
  );

  it.each(['html', 'xml'] as const)(
    'ignores sections:[…] on an over-budget %s rendition, says so, and never promises the document',
    async (format) => {
      const result = await call(rawOfBytes(format, 50_000), {
        format,
        sections: ['Artikel 2', 'Artikel 2'],
      });

      expect(result.structuredContent).toMatchObject({ kind: 'link', truncated: true });
      expect(result.structuredContent).not.toHaveProperty('text');
      const { notice } = result.structuredContent as { notice: string };
      expect(notice).toContain('sections:[…] was ignored');
      expect(notice).toContain('"Artikel 2"');
      expect(notice).toContain(`content_urls.${format}`);
      expect(notice).not.toContain('The whole document follows');
    },
  );

  it('keeps the under-budget selector notice, which still returns the document', async () => {
    const text = rawOfBytes('xml', 2_000);
    const result = await call(text, { format: 'xml', sections: ['Artikel 2'] });

    expect(result.structuredContent).toMatchObject({ kind: 'full', text });
    expect((result.structuredContent as { notice: string }).notice).toContain(
      'The whole document follows',
    );
  });

  // The fence the framework emits is one backtick longer than the longest run in the text,
  // so nothing inside the rendition can close it early, open a link, or run script.
  it('fences hostile raw text so content[] carries it verbatim', async () => {
    const hostile = [
      '<p>`one` ``two`` ```three``` ``````six``````</p>',
      '``````',
      '</code></pre><script>alert(1)</script><img src=x onerror=alert(2)>',
      '[x]: javascript:alert(3)',
      '[x] [click](javascript:alert(4))',
      '<!-- closed --> <!-- unclosed',
      '~~~',
      '    indented four',
      '\tindented tab',
      '        indented eight\r',
      '```',
    ].join('\n');
    const result = await call(hostile, { format: 'html' });

    expect(result.structuredContent).toMatchObject({ kind: 'full', text: hostile });
    const fence = '`'.repeat(7);
    expect(contentText(result).endsWith(`\n\n${fence}html\n${hostile}\n${fence}`)).toBe(true);
  });

  it('returns a real Nutzdaten XML rendition under the budget byte-identical to the artifact', async () => {
    const xml = fixture('document-begut-nutzdaten.xml');
    const result = await call(xml, { format: 'xml' });

    expect(result.structuredContent).toMatchObject({
      kind: 'full',
      text: xml,
      byte_size: encoder.encode(xml).length,
    });
    expect(contentText(result)).toContain(markdown().codeBlock(xml, 'xml').build());
  });

  it('applies the same rule to a companion document addressed by document_url', async () => {
    const folder =
      'https://www.ris.bka.gv.at/Dokumente/Begut/BEGUT_8E53444F_FF2D_4C7A_944B_B79785E8F290';
    const stem = 'Materialien_0001_2716E555_EB43_4642_A87A_3CF88FFCDB08';
    fetchDocumentContent.mockResolvedValue({
      text: rawOfBytes('html', 255_292),
      byteSize: 1,
      url: 'https://x',
    });
    const result = await runToolContract(risGetDocument, {
      document_url: `${folder}/${stem}.html`,
      format: 'html',
    });

    expect(result.structuredContent).toMatchObject({
      kind: 'link',
      truncated: true,
      byte_size: 255_292,
      content_urls: { html: onContentHost(`${folder}/${stem}.html`) },
    });
    expect((result.structuredContent as { notice: string }).notice).toContain(
      onContentHost(`${folder}/${stem}.html`),
    );
  });
});

// Every markdown arm — whole, selected, selector miss, selector ignored, section outline,
// window outline — pinned on both surfaces: structuredContent by strict equality, content[] by
// inline snapshot. Any byte that moves on the markdown path fails here. The sr-only and
// synthetic rows are the output this code produced before the raw-format budget existed; the
// four RegV rows carry the statutory list labels (#52) and mid-line ordinals without a
// backslash (#60) of that fixture's Absatz and Ziffer lists, and the two that include
// Artikel 1 carry the hard breaks between its Absatz (72) list lines (`\x20\x20` in a snapshot
// is that trailing hard-break space). Every row's content_urls sit on the default content host,
// https://ogd.ris.bka.gv.at (#75), and render as `[HTML](<url>)` destinations (#79). The notice
// trailer is escaped Markdown, so its `sections:[…]` reads `sections:\[…\]` there (#88). Every
// row's text comes from the HTML rendition, and says so as text_source (#97).
describe('risGetDocument — markdown output unchanged by the raw-format budget (#36)', () => {
  /** The structuredContent fields every row shares: one BrKons document, rendered as markdown. */
  const MARKDOWN_RECORD = {
    application: 'BrKons',
    binding_status: 'consolidated_informational',
    content_urls: {
      html: 'https://ogd.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40262691/NOR40262691.html',
      pdf: 'https://ogd.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40262691/NOR40262691.pdf',
      rtf: 'https://ogd.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40262691/NOR40262691.rtf',
      xml: 'https://ogd.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40262691/NOR40262691.xml',
    },
    document_number: 'NOR40262691',
    format: 'markdown',
    text_source: 'html',
  };
  /** The RegV fixture's three Artikel sections as markdown; the whole text is all three. */
  const ARTIKEL_1 =
    '## Artikel 1  \nÄnderung des Familienlastenausgleichsgesetzes 1967\n\nDas Bundesgesetz betreffend den Familienlastenausgleich durch Beihilfen (Familienlastenausgleichsgesetz 1967), BGBl. Nr. 376/1967, zuletzt geändert durch das Bundesgesetz BGBl. I Nr. 115/2025, wird wie folgt geändert:\n\n1. § 39 Abs. 2 lit. b lautet:\n\n„b) vom Aufkommen an Einkommensteuer sind jährlich 1 300 000 000 € vor Abzug aller im jeweiligen Finanzausgleichsgesetz vorgesehenen Ertragsanteile in monatlich gleich hohen Teilbeträgen dem Ausgleichsfonds für Familienbeihilfen zuzuweisen;“\n\n2. § 41 Abs. 4 lit. f entfällt.\n\n3. Dem § 41 Abs. 5 wird folgender Satz angefügt:\n\n„Ab dem Kalenderjahr 2028 beträgt der Beitrag 2,7 v.H. der Beitragsgrundlage.“\n\n4. § 42a entfällt.\n\n5. In § 55 Abs. 68 wird die Wortfolge „2026 und 2027“ durch die Wortfolge „2026 bis 2028“ und der Ausdruck „BGBl. I Nr. 25/2025“ durch den Ausdruck „BGBl. I Nr. 97/2024“ ersetzt.\n\n6. Dem § 55 wird folgender Abs. 72 angefügt:\n\n„(72) Für das Inkrafttreten der vom Budgetbegleitgesetz 2027-2028, BGBl. I Nr. xxx/2026, erfassten Bestimmungen gilt Folgendes:  \n  1. § 41 Abs. 5 in der Fassung des genannten Bundesgesetzes tritt mit dem der Kundmachung des genannten Bundesgesetzes folgenden Tag in Kraft und ist erstmals in Bezug auf das Kalenderjahr 2028 anzuwenden. Gleichzeitig tritt § 42a außer Kraft.  \n  2. § 39 Abs. 2 lit. b in der Fassung des genannten Bundesgesetzes tritt mit 1. Jänner 2028 in Kraft. Gleichzeitig tritt § 41 Abs. 4 lit. f außer Kraft.  \n  3. § 55 Abs. 68 in der Fassung des genannten Bundesgesetzes tritt mit Ablauf des Tages der Kundmachung in Kraft.“\n\n';
  const ARTIKEL_2 =
    '## Artikel 2  \nÄnderung des Kinderbetreuungsgeldgesetzes\n\nDas Kinderbetreuungsgeldgesetz (KBGG), BGBl. I Nr. 103/2001, zuletzt geändert durch das Bundesgesetz BGBl. I Nr. 115/2025, wird wie folgt geändert:\n\n1. In § 50 wird dem mit der Novelle BGBl. I Nr. 115/2025 neu erlassenen Absatz nach Abs. 37 die Absatzbezeichnung „(38)“ vorangestellt.\n\n2. Dem § 50 wird folgender Abs. 50 angefügt:\n\n„(50) Die Absatzbezeichnung des Abs. 38 in der Fassung des Budgetbegleitgesetzes 2027-2028, BGBl. I Nr. xxx/2026, tritt rückwirkend mit 1. Jänner 2026 in Kraft.“\n\n3. Nach § 50 wird folgender § 51 angefügt:\n\n„§ 51 (1) § 3 Abs. 1a, § 24a Abs. 2a und § 33 Abs. 6 in der Fassung des Bundesgesetzes BGBl. I Nr. 174/2022 sowie § 24d Abs. 1 zweiter bis vierter Satz in der Fassung des Budgetbegleitgesetzes 2025, BGBl. I Nr. 25/2025, kommen für die Kalenderjahre 2026 bis 2028 nicht zur Anwendung.\n\n(2) § 51 Abs. 1 in der Fassung des Budgetbegleitgesetzes 2027-2028, BGBl. I Nr. xxx/2026, tritt mit dem auf die Kundmachung folgenden Tag in Kraft.“\n\n';
  const ARTIKEL_3 =
    '## Artikel 3  \nÄnderung des Familienzeitbonusgesetzes\n\nDas Bundesgesetz über die Gewährung eines Bonus für Väter während der Familienzeit (Familienzeitbonusgesetz – FamZeitbG), BGBl. I Nr. 53/2016, zuletzt geändert durch das Budgetbegleitgesetz 2025, BGBl. I Nr. 25/2025, wird wie folgt geändert:\n\n1. In § 12 Abs. 10 wird die Wortfolge „2026 und 2027“ durch die Wortfolge „2026 bis 2028“ und der Ausdruck „BGBl. I Nr. 115/2023“ durch den Ausdruck „BGBl. I Nr. 174/2022“ ersetzt.\n\n2. Dem § 12 wird folgender Abs. 11 angefügt:\n\n„(11) § 12 Abs. 10 in der Fassung des Budgetbegleitgesetzes 2027-2028, BGBl. I Nr. xxx/2026, tritt mit dem auf die Kundmachung folgenden Tag in Kraft.“';
  /** The three-section outline a selector miss returns for the RegV fixture. */
  const ARTIKEL_OUTLINE = [
    { bytes: 1675, name: 'Artikel 1' },
    { bytes: 1062, name: 'Artikel 2' },
    { bytes: 711, name: 'Artikel 3' },
  ];

  /** One markdown call over the wire for NOR40262691 against `html`. */
  async function run(html: string, input: { sections?: string[] } = {}) {
    fetchDocumentContent.mockResolvedValue({ text: html, byteSize: 1, url: 'https://x' });
    return await runToolContract(risGetDocument, {
      document_number: 'NOR40262691',
      application: 'BrKons',
      ...input,
    });
  }

  it('whole, sr-only twins', async () => {
    const result = await run(SR_ONLY_HTML);
    expect(result.structuredContent).toStrictEqual({
      ...MARKDOWN_RECORD,
      byte_size: 337,
      kind: 'full',
      text: '# Kurztitel\n\nDatenschutzgesetz\n\n# Kundmachungsorgan\n\nBGBl. I Nr. 165/1999 zuletzt geändert durch BGBl. I Nr. 70/2024\n\n# Typ\n\nBG\n\n# §/Artikel/Anlage\n\n§ 0\n\n| InhaltsverzeichnisArtikel 1(Verfassungsbestimmung) | ← |\n| --- | --- |\n| § 1 | Grundrecht auf Datenschutz |\n| (Anm.: §§ 2 und 3 aufgehoben durch BGBl. I Nr. 14/2019) | ← |',
    });
    expect(result.content).toMatchInlineSnapshot(`
      [
        {
          "text": "## NOR40262691 (BrKons)
      **Binding:** consolidated_informational | **Format:** markdown | **Kind:** full | **Text source:** html
      **Size:** 337 bytes
      **Renditions:** [HTML](<https://ogd.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40262691/NOR40262691.html>) · [PDF](<https://ogd.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40262691/NOR40262691.pdf>) · [RTF](<https://ogd.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40262691/NOR40262691.rtf>) · [XML](<https://ogd.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40262691/NOR40262691.xml>)

      # Kurztitel

      Datenschutzgesetz

      # Kundmachungsorgan

      BGBl. I Nr. 165/1999 zuletzt geändert durch BGBl. I Nr. 70/2024

      # Typ

      BG

      # §/Artikel/Anlage

      § 0

      | InhaltsverzeichnisArtikel 1(Verfassungsbestimmung) | ← |
      | --- | --- |
      | § 1 | Grundrecht auf Datenschutz |
      | (Anm.: §§ 2 und 3 aufgehoben durch BGBl. I Nr. 14/2019) | ← |",
          "type": "text",
        },
      ]
    `);
  });

  it('whole, Artikel sections under budget', async () => {
    const result = await run(ARTIKEL_SECTIONS_HTML);
    expect(result.structuredContent).toStrictEqual({
      ...MARKDOWN_RECORD,
      byte_size: 3448,
      kind: 'full',
      text: ARTIKEL_1 + ARTIKEL_2 + ARTIKEL_3,
    });
    expect(result.content).toMatchInlineSnapshot(`
      [
        {
          "text": "## NOR40262691 (BrKons)
      **Binding:** consolidated_informational | **Format:** markdown | **Kind:** full | **Text source:** html
      **Size:** 3448 bytes
      **Renditions:** [HTML](<https://ogd.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40262691/NOR40262691.html>) · [PDF](<https://ogd.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40262691/NOR40262691.pdf>) · [RTF](<https://ogd.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40262691/NOR40262691.rtf>) · [XML](<https://ogd.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40262691/NOR40262691.xml>)

      ## Artikel 1\x20\x20
      Änderung des Familienlastenausgleichsgesetzes 1967

      Das Bundesgesetz betreffend den Familienlastenausgleich durch Beihilfen (Familienlastenausgleichsgesetz 1967), BGBl. Nr. 376/1967, zuletzt geändert durch das Bundesgesetz BGBl. I Nr. 115/2025, wird wie folgt geändert:

      1. § 39 Abs. 2 lit. b lautet:

      „b) vom Aufkommen an Einkommensteuer sind jährlich 1 300 000 000 € vor Abzug aller im jeweiligen Finanzausgleichsgesetz vorgesehenen Ertragsanteile in monatlich gleich hohen Teilbeträgen dem Ausgleichsfonds für Familienbeihilfen zuzuweisen;“

      2. § 41 Abs. 4 lit. f entfällt.

      3. Dem § 41 Abs. 5 wird folgender Satz angefügt:

      „Ab dem Kalenderjahr 2028 beträgt der Beitrag 2,7 v.H. der Beitragsgrundlage.“

      4. § 42a entfällt.

      5. In § 55 Abs. 68 wird die Wortfolge „2026 und 2027“ durch die Wortfolge „2026 bis 2028“ und der Ausdruck „BGBl. I Nr. 25/2025“ durch den Ausdruck „BGBl. I Nr. 97/2024“ ersetzt.

      6. Dem § 55 wird folgender Abs. 72 angefügt:

      „(72) Für das Inkrafttreten der vom Budgetbegleitgesetz 2027-2028, BGBl. I Nr. xxx/2026, erfassten Bestimmungen gilt Folgendes:\x20\x20
        1. § 41 Abs. 5 in der Fassung des genannten Bundesgesetzes tritt mit dem der Kundmachung des genannten Bundesgesetzes folgenden Tag in Kraft und ist erstmals in Bezug auf das Kalenderjahr 2028 anzuwenden. Gleichzeitig tritt § 42a außer Kraft.\x20\x20
        2. § 39 Abs. 2 lit. b in der Fassung des genannten Bundesgesetzes tritt mit 1. Jänner 2028 in Kraft. Gleichzeitig tritt § 41 Abs. 4 lit. f außer Kraft.\x20\x20
        3. § 55 Abs. 68 in der Fassung des genannten Bundesgesetzes tritt mit Ablauf des Tages der Kundmachung in Kraft.“

      ## Artikel 2\x20\x20
      Änderung des Kinderbetreuungsgeldgesetzes

      Das Kinderbetreuungsgeldgesetz (KBGG), BGBl. I Nr. 103/2001, zuletzt geändert durch das Bundesgesetz BGBl. I Nr. 115/2025, wird wie folgt geändert:

      1. In § 50 wird dem mit der Novelle BGBl. I Nr. 115/2025 neu erlassenen Absatz nach Abs. 37 die Absatzbezeichnung „(38)“ vorangestellt.

      2. Dem § 50 wird folgender Abs. 50 angefügt:

      „(50) Die Absatzbezeichnung des Abs. 38 in der Fassung des Budgetbegleitgesetzes 2027-2028, BGBl. I Nr. xxx/2026, tritt rückwirkend mit 1. Jänner 2026 in Kraft.“

      3. Nach § 50 wird folgender § 51 angefügt:

      „§ 51 (1) § 3 Abs. 1a, § 24a Abs. 2a und § 33 Abs. 6 in der Fassung des Bundesgesetzes BGBl. I Nr. 174/2022 sowie § 24d Abs. 1 zweiter bis vierter Satz in der Fassung des Budgetbegleitgesetzes 2025, BGBl. I Nr. 25/2025, kommen für die Kalenderjahre 2026 bis 2028 nicht zur Anwendung.

      (2) § 51 Abs. 1 in der Fassung des Budgetbegleitgesetzes 2027-2028, BGBl. I Nr. xxx/2026, tritt mit dem auf die Kundmachung folgenden Tag in Kraft.“

      ## Artikel 3\x20\x20
      Änderung des Familienzeitbonusgesetzes

      Das Bundesgesetz über die Gewährung eines Bonus für Väter während der Familienzeit (Familienzeitbonusgesetz – FamZeitbG), BGBl. I Nr. 53/2016, zuletzt geändert durch das Budgetbegleitgesetz 2025, BGBl. I Nr. 25/2025, wird wie folgt geändert:

      1. In § 12 Abs. 10 wird die Wortfolge „2026 und 2027“ durch die Wortfolge „2026 bis 2028“ und der Ausdruck „BGBl. I Nr. 115/2023“ durch den Ausdruck „BGBl. I Nr. 174/2022“ ersetzt.

      2. Dem § 12 wird folgender Abs. 11 angefügt:

      „(11) § 12 Abs. 10 in der Fassung des Budgetbegleitgesetzes 2027-2028, BGBl. I Nr. xxx/2026, tritt mit dem auf die Kundmachung folgenden Tag in Kraft.“",
          "type": "text",
        },
      ]
    `);
  });

  it('selected section', async () => {
    const result = await run(ARTIKEL_SECTIONS_HTML, { sections: ['Artikel 2'] });
    expect(result.structuredContent).toStrictEqual({
      ...MARKDOWN_RECORD,
      byte_size: 1062,
      kind: 'full',
      text: ARTIKEL_2,
    });
    expect(result.content).toMatchInlineSnapshot(`
      [
        {
          "text": "## NOR40262691 (BrKons)
      **Binding:** consolidated_informational | **Format:** markdown | **Kind:** full | **Text source:** html
      **Size:** 1062 bytes
      **Renditions:** [HTML](<https://ogd.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40262691/NOR40262691.html>) · [PDF](<https://ogd.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40262691/NOR40262691.pdf>) · [RTF](<https://ogd.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40262691/NOR40262691.rtf>) · [XML](<https://ogd.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40262691/NOR40262691.xml>)

      ## Artikel 2\x20\x20
      Änderung des Kinderbetreuungsgeldgesetzes

      Das Kinderbetreuungsgeldgesetz (KBGG), BGBl. I Nr. 103/2001, zuletzt geändert durch das Bundesgesetz BGBl. I Nr. 115/2025, wird wie folgt geändert:

      1. In § 50 wird dem mit der Novelle BGBl. I Nr. 115/2025 neu erlassenen Absatz nach Abs. 37 die Absatzbezeichnung „(38)“ vorangestellt.

      2. Dem § 50 wird folgender Abs. 50 angefügt:

      „(50) Die Absatzbezeichnung des Abs. 38 in der Fassung des Budgetbegleitgesetzes 2027-2028, BGBl. I Nr. xxx/2026, tritt rückwirkend mit 1. Jänner 2026 in Kraft.“

      3. Nach § 50 wird folgender § 51 angefügt:

      „§ 51 (1) § 3 Abs. 1a, § 24a Abs. 2a und § 33 Abs. 6 in der Fassung des Bundesgesetzes BGBl. I Nr. 174/2022 sowie § 24d Abs. 1 zweiter bis vierter Satz in der Fassung des Budgetbegleitgesetzes 2025, BGBl. I Nr. 25/2025, kommen für die Kalenderjahre 2026 bis 2028 nicht zur Anwendung.

      (2) § 51 Abs. 1 in der Fassung des Budgetbegleitgesetzes 2027-2028, BGBl. I Nr. xxx/2026, tritt mit dem auf die Kundmachung folgenden Tag in Kraft.“

      ",
          "type": "text",
        },
      ]
    `);
  });

  it('partial selector miss', async () => {
    const result = await run(ARTIKEL_SECTIONS_HTML, { sections: ['Artikel 2', 'Artikel 9'] });
    expect(result.structuredContent).toStrictEqual({
      ...MARKDOWN_RECORD,
      byte_size: 1062,
      kind: 'full',
      notice:
        'Returned only the matched entries — "Artikel 9" named no entry of this document and was skipped. This document has 3 §/Artikel/Anlage sections; copy a name verbatim and re-call ris_get_document with the same addressing — e.g. "Artikel 1", "Artikel 2", "Artikel 3".',
      text: ARTIKEL_2,
    });
    expect(result.content).toMatchInlineSnapshot(`
      [
        {
          "text": "## NOR40262691 (BrKons)
      **Binding:** consolidated_informational | **Format:** markdown | **Kind:** full | **Text source:** html
      **Size:** 1062 bytes
      **Renditions:** [HTML](<https://ogd.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40262691/NOR40262691.html>) · [PDF](<https://ogd.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40262691/NOR40262691.pdf>) · [RTF](<https://ogd.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40262691/NOR40262691.rtf>) · [XML](<https://ogd.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40262691/NOR40262691.xml>)

      ## Artikel 2\x20\x20
      Änderung des Kinderbetreuungsgeldgesetzes

      Das Kinderbetreuungsgeldgesetz (KBGG), BGBl. I Nr. 103/2001, zuletzt geändert durch das Bundesgesetz BGBl. I Nr. 115/2025, wird wie folgt geändert:

      1. In § 50 wird dem mit der Novelle BGBl. I Nr. 115/2025 neu erlassenen Absatz nach Abs. 37 die Absatzbezeichnung „(38)“ vorangestellt.

      2. Dem § 50 wird folgender Abs. 50 angefügt:

      „(50) Die Absatzbezeichnung des Abs. 38 in der Fassung des Budgetbegleitgesetzes 2027-2028, BGBl. I Nr. xxx/2026, tritt rückwirkend mit 1. Jänner 2026 in Kraft.“

      3. Nach § 50 wird folgender § 51 angefügt:

      „§ 51 (1) § 3 Abs. 1a, § 24a Abs. 2a und § 33 Abs. 6 in der Fassung des Bundesgesetzes BGBl. I Nr. 174/2022 sowie § 24d Abs. 1 zweiter bis vierter Satz in der Fassung des Budgetbegleitgesetzes 2025, BGBl. I Nr. 25/2025, kommen für die Kalenderjahre 2026 bis 2028 nicht zur Anwendung.

      (2) § 51 Abs. 1 in der Fassung des Budgetbegleitgesetzes 2027-2028, BGBl. I Nr. xxx/2026, tritt mit dem auf die Kundmachung folgenden Tag in Kraft.“

      ",
          "type": "text",
        },
        {
          "text": "

      > Returned only the matched entries — "Artikel 9" named no entry of this document and was skipped. This document has 3 §/Artikel/Anlage sections; copy a name verbatim and re-call ris_get_document with the same addressing — e.g. "Artikel 1", "Artikel 2", "Artikel 3".",
          "type": "text",
        },
      ]
    `);
  });

  it('total selector miss', async () => {
    const result = await run(ARTIKEL_SECTIONS_HTML, { sections: ['Artikel 9999'] });
    expect(result.structuredContent).toStrictEqual({
      ...MARKDOWN_RECORD,
      byte_size: 3448,
      kind: 'outline',
      notice:
        'sections:[…] matched nothing — "Artikel 9999" named no section of this document, so the outline below is a selector mismatch, not a size overflow. Copy a name verbatim from sections and re-call ris_get_document with the same addressing — e.g. "Artikel 1", "Artikel 2", "Artikel 3".',
      sections: ARTIKEL_OUTLINE,
      truncated: true,
    });
    expect(result.content).toMatchInlineSnapshot(`
      [
        {
          "text": "## NOR40262691 (BrKons)
      **Binding:** consolidated_informational | **Format:** markdown | **Kind:** outline | **Text source:** html
      **Size:** 3448 bytes (truncated — retrieve sections from the outline below)
      **Renditions:** [HTML](<https://ogd.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40262691/NOR40262691.html>) · [PDF](<https://ogd.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40262691/NOR40262691.pdf>) · [RTF](<https://ogd.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40262691/NOR40262691.rtf>) · [XML](<https://ogd.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40262691/NOR40262691.xml>)

      **3 sections** (retrieve by name):
      - \`Artikel 1\` — 1675 bytes
      - \`Artikel 2\` — 1062 bytes
      - \`Artikel 3\` — 711 bytes",
          "type": "text",
        },
        {
          "text": "

      > sections:\\[…\\] matched nothing — "Artikel 9999" named no section of this document, so the outline below is a selector mismatch, not a size overflow. Copy a name verbatim from sections and re-call ris_get_document with the same addressing — e.g. "Artikel 1", "Artikel 2", "Artikel 3".",
          "type": "text",
        },
      ]
    `);
  });

  it('section outline', async () => {
    const result = await run(midSizedArticlesHtml());
    expect(result.structuredContent).toStrictEqual({
      ...MARKDOWN_RECORD,
      byte_size: 72_093,
      kind: 'outline',
      notice:
        'Document too large to return in full (72093 bytes). Re-call ris_get_document with the same addressing plus sections:[…] naming entries from the outline — e.g. "Artikel 1", "Artikel 2", "Artikel 3".',
      sections: [
        { bytes: 12_016, name: 'Artikel 1' },
        { bytes: 12_016, name: 'Artikel 2' },
        { bytes: 12_016, name: 'Artikel 3' },
        { bytes: 12_016, name: 'Artikel 4' },
        { bytes: 12_016, name: 'Artikel 5' },
        { bytes: 12_013, name: 'Artikel 6' },
      ],
      truncated: true,
    });
    expect(result.content).toMatchInlineSnapshot(`
      [
        {
          "text": "## NOR40262691 (BrKons)
      **Binding:** consolidated_informational | **Format:** markdown | **Kind:** outline | **Text source:** html
      **Size:** 72093 bytes (truncated — retrieve sections from the outline below)
      **Renditions:** [HTML](<https://ogd.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40262691/NOR40262691.html>) · [PDF](<https://ogd.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40262691/NOR40262691.pdf>) · [RTF](<https://ogd.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40262691/NOR40262691.rtf>) · [XML](<https://ogd.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40262691/NOR40262691.xml>)

      **6 sections** (retrieve by name):
      - \`Artikel 1\` — 12016 bytes
      - \`Artikel 2\` — 12016 bytes
      - \`Artikel 3\` — 12016 bytes
      - \`Artikel 4\` — 12016 bytes
      - \`Artikel 5\` — 12016 bytes
      - \`Artikel 6\` — 12013 bytes",
          "type": "text",
        },
        {
          "text": "

      > Document too large to return in full (72093 bytes). Re-call ris_get_document with the same addressing plus sections:\\[…\\] naming entries from the outline — e.g. "Artikel 1", "Artikel 2", "Artikel 3".",
          "type": "text",
        },
      ]
    `);
  });

  it('window outline', async () => {
    const result = await run(headingFreeDecisionHtml(400));
    expect(result.structuredContent).toStrictEqual({
      ...MARKDOWN_RECORD,
      byte_size: 117_087,
      kind: 'outline',
      notice:
        'Document too large to return in full (117087 bytes). It carries no §/Artikel/Anlage headings, so the outline lists 3 contiguous windows covering the whole text — read them in the order they are named, and expect a window to open mid-sentence, since the cuts are line breaks rather than sentence or § boundaries. Re-call ris_get_document with the same addressing plus sections:[…] naming entries from the outline — e.g. "Part 1 of 3", "Part 2 of 3", "Part 3 of 3".',
      sections: [
        { bytes: 39_151, name: 'Part 1 of 3' },
        { bytes: 38_969, name: 'Part 2 of 3' },
        { bytes: 38_967, name: 'Part 3 of 3' },
      ],
      truncated: true,
    });
    expect(result.content).toMatchInlineSnapshot(`
      [
        {
          "text": "## NOR40262691 (BrKons)
      **Binding:** consolidated_informational | **Format:** markdown | **Kind:** outline | **Text source:** html
      **Size:** 117087 bytes (truncated — retrieve sections from the outline below)
      **Renditions:** [HTML](<https://ogd.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40262691/NOR40262691.html>) · [PDF](<https://ogd.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40262691/NOR40262691.pdf>) · [RTF](<https://ogd.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40262691/NOR40262691.rtf>) · [XML](<https://ogd.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40262691/NOR40262691.xml>)

      **3 windows** (retrieve by name, in this order):
      - \`Part 1 of 3\` — 39151 bytes
      - \`Part 2 of 3\` — 38969 bytes
      - \`Part 3 of 3\` — 38967 bytes",
          "type": "text",
        },
        {
          "text": "

      > Document too large to return in full (117087 bytes). It carries no §/Artikel/Anlage headings, so the outline lists 3 contiguous windows covering the whole text — read them in the order they are named, and expect a window to open mid-sentence, since the cuts are line breaks rather than sentence or § boundaries. Re-call ris_get_document with the same addressing plus sections:\\[…\\] naming entries from the outline — e.g. "Part 1 of 3", "Part 2 of 3", "Part 3 of 3".",
          "type": "text",
        },
      ]
    `);
  });

  it('selector ignored', async () => {
    const result = await run(headingFreeDecisionHtml(20), { sections: ['Artikel 2'] });
    const paragraph = 'Der Beschwerdeführer brachte vor. '.repeat(8);
    expect(result.structuredContent).toStrictEqual({
      ...MARKDOWN_RECORD,
      byte_size: 5827,
      kind: 'full',
      notice:
        'sections:[…] was ignored — this rendition has no addressable entries, so "Artikel 2" could not be resolved. Raw html and xml are never sliced; markdown carries entries when it has §/Artikel/Anlage headings, or once it overflows the 40000-byte budget. The whole document follows.',
      text: Array.from({ length: 20 }, (_, i) => `xPARAx${i}x ${paragraph}`)
        .join('\n\n')
        .trimEnd(),
    });
    expect(result.content).toMatchInlineSnapshot(`
      [
        {
          "text": "## NOR40262691 (BrKons)
      **Binding:** consolidated_informational | **Format:** markdown | **Kind:** full | **Text source:** html
      **Size:** 5827 bytes
      **Renditions:** [HTML](<https://ogd.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40262691/NOR40262691.html>) · [PDF](<https://ogd.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40262691/NOR40262691.pdf>) · [RTF](<https://ogd.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40262691/NOR40262691.rtf>) · [XML](<https://ogd.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40262691/NOR40262691.xml>)

      xPARAx0x Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor.\x20

      xPARAx1x Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor.\x20

      xPARAx2x Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor.\x20

      xPARAx3x Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor.\x20

      xPARAx4x Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor.\x20

      xPARAx5x Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor.\x20

      xPARAx6x Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor.\x20

      xPARAx7x Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor.\x20

      xPARAx8x Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor.\x20

      xPARAx9x Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor.\x20

      xPARAx10x Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor.\x20

      xPARAx11x Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor.\x20

      xPARAx12x Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor.\x20

      xPARAx13x Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor.\x20

      xPARAx14x Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor.\x20

      xPARAx15x Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor.\x20

      xPARAx16x Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor.\x20

      xPARAx17x Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor.\x20

      xPARAx18x Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor.\x20

      xPARAx19x Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor. Der Beschwerdeführer brachte vor.",
          "type": "text",
        },
        {
          "text": "

      > sections:\\[…\\] was ignored — this rendition has no addressable entries, so "Artikel 2" could not be resolved. Raw html and xml are never sliced; markdown carries entries when it has §/Artikel/Anlage headings, or once it overflows the 40000-byte budget. The whole document follows.",
          "type": "text",
        },
      ]
    `);
  });
});

describe('risGetDocument — sections selector disclosure (under budget)', () => {
  // The overflow arm always disclosed a mismatch by re-emitting an outline. Under the byte
  // budget the same no-match used to fall through and return the whole document with
  // kind: full and no signal — the caller could not tell "your names were wrong" from
  // "that section really is that large".
  it('returns just the named section when the selector matches', async () => {
    const { ctx, result } = await callTool(ARTIKEL_SECTIONS_HTML, { sections: ['Artikel 2'] });

    expect(result.kind).toBe('full');
    expect(result.text).toContain('Änderung des Kinderbetreuungsgeldgesetzes');
    expect(result.text).not.toContain('Änderung des Familienlastenausgleichsgesetzes');
    expect(result.byte_size).toBe(new TextEncoder().encode(result.text as string).length);
    expect(result.sections).toBeUndefined();
    expect(getEnrichment(ctx).notice).toBeUndefined();
  });

  it('returns the section roster with a notice when the selector matches nothing', async () => {
    const { ctx, result } = await callTool(ARTIKEL_SECTIONS_HTML, { sections: ['Artikel 9999'] });

    expect(result.kind).toBe('outline');
    expect(result.truncated).toBe(true);
    expect(result.text).toBeUndefined();
    expect(result.sections?.map((section) => section.name)).toEqual([
      'Artikel 1',
      'Artikel 2',
      'Artikel 3',
    ]);
    const bytes = result.sections?.map((section) => section.bytes) ?? [];
    expect(bytes).toEqual([...bytes].sort((a, b) => b - a));

    const notice = getEnrichment(ctx).notice as string;
    expect(notice).toContain('"Artikel 9999"');
    expect(notice).toContain('matched nothing');
    // The disclosure a caller needs: this outline is a selector miss, not an oversized document.
    expect(notice).toContain('not a size overflow');
  });

  it('names the dropped entries when only some of the selector matches', async () => {
    const { ctx, result } = await callTool(ARTIKEL_SECTIONS_HTML, {
      sections: ['Artikel 2', 'Artikel 9999'],
    });

    expect(result.kind).toBe('full');
    expect(result.text).toContain('Änderung des Kinderbetreuungsgeldgesetzes');
    const notice = getEnrichment(ctx).notice as string;
    expect(notice).toContain('"Artikel 9999"');
    expect(notice).toContain('was skipped');
  });

  // The notice used to send the caller back without sections:[…] "for the outline of all N
  // sections" — a re-call that only outlines a document over the byte budget and returns the
  // whole text for every document under it, which is where a partial miss is disclosed at
  // all. It names candidates from the roster it already holds instead.
  it('offers section names on a partial miss instead of promising an unreachable outline', async () => {
    const { ctx } = await callTool(ARTIKEL_SECTIONS_HTML, {
      sections: ['Artikel 2', 'Artikel 9999'],
    });
    const notice = getEnrichment(ctx).notice as string;

    expect(notice).toContain('3 §/Artikel/Anlage sections');
    expect(notice).toContain('copy a name verbatim');
    expect(notice).toContain('"Artikel 1"');
    expect(notice).not.toContain('without sections');

    // And the promise the old wording made is genuinely unreachable here: the same call
    // without sections:[…] returns the whole document, not an outline.
    const { result: reCall } = await callTool(ARTIKEL_SECTIONS_HTML, {});
    expect(reCall.kind).toBe('full');
    expect(reCall.sections).toBeUndefined();
  });

  // Two paths reach an empty roster now, and the notice names both: a raw rendition, which is
  // never sliced, and markdown that is under the budget and carries no headings. A caller told
  // only about headings would retry the same selector on a larger document of the same shape.
  it('says the selector was ignored on a raw rendition, naming both causes', async () => {
    const { ctx, result } = await callTool(SR_ONLY_HTML, {
      format: 'html',
      sections: ['Artikel 2'],
    });

    expect(result.kind).toBe('full');
    expect(result.text).toBe(SR_ONLY_HTML);
    const notice = getEnrichment(ctx).notice as string;
    expect(notice).toContain('no addressable entries');
    expect(notice).toContain('Raw html and xml are never sliced');
    expect(notice).toContain('§/Artikel/Anlage headings');
    expect(notice).toContain(String(OUTLINE_BUDGET_BYTES));
    expect(notice).toContain('"Artikel 2"');
  });

  it('says the selector was ignored on under-budget heading-free markdown', async () => {
    const { ctx, result } = await callTool(headingFreeDecisionHtml(20), {
      document_number: 'JJT_20260101_BVWG_003',
      application: 'Bvwg',
      sections: ['Artikel 2'],
    });

    expect(result.kind).toBe('full');
    expect(result.byte_size).toBeLessThan(OUTLINE_BUDGET_BYTES);
    expect(result.text).toContain('xPARAx0x');
    expect(getEnrichment(ctx).notice).toContain('no addressable entries');
  });
});

// The framework writes a notice into content[] as authored Markdown, and these notices quote
// caller text — an unmatched sections:[…] name, a document_number inside a URL — so content[]
// has to escape it to read back what structuredContent.notice carries (#88).
describe('risGetDocument — notices read back verbatim in content[]', () => {
  /** A RegV document; its rendition is the three-Artikel fixture, under the byte budget. */
  const REGV = {
    application: 'RegV',
    document_number: 'REGV_1ADD1A33_54AA_4943_99C3_C6C6E7D434C3',
  };
  const NAME = '*Artikel* [9]';

  /** One call over the wire against canned rendition text. */
  function call(text: string, input: Record<string, unknown>) {
    fetchDocumentContent.mockResolvedValue({ text, byteSize: text.length, url: 'https://x' });
    return runToolContract(risGetDocument, input);
  }

  /**
   * Assert a CommonMark parse of the content[] trailer — the framework appends it after
   * format() — reads exactly one block quote holding structuredContent.notice as written, and
   * return that notice.
   */
  function expectNoticeReadBack(result: ToolResult): string {
    expect(result.isError).not.toBe(true);
    const { notice } = result.structuredContent as { notice?: string };
    if (notice === undefined) throw new Error('expected a notice in structuredContent');
    expect(result.content).toHaveLength(2);
    const trailer = result.content[1];
    if (trailer?.type !== 'text') throw new Error('expected a text trailer in content[]');
    expect(readCommonMark(trailer.text)).toBe(
      ['⟨blockquote_open⟩', notice, '⟨blockquote_close⟩'].join('\n\n'),
    );
    return notice;
  }

  it('reads back an unmatched name on a total miss (kind: outline)', async () => {
    const result = await call(ARTIKEL_SECTIONS_HTML, { ...REGV, sections: [NAME] });

    expect(result.structuredContent).toMatchObject({ kind: 'outline' });
    const notice = expectNoticeReadBack(result);
    expect(notice).toContain(`"${NAME}" named no section of this document`);
    expect(notice).not.toContain('\\');
  });

  it('reads back an unmatched name on a partial miss (kind: full)', async () => {
    const result = await call(ARTIKEL_SECTIONS_HTML, { ...REGV, sections: ['Artikel 2', NAME] });

    expect(result.structuredContent).toMatchObject({ kind: 'full' });
    const notice = expectNoticeReadBack(result);
    expect(notice).toContain(`"${NAME}" named no entry of this document`);
    expect(notice).not.toContain('\\');
  });

  // isDocumentNumber admits `~`, which encodeURIComponent leaves as is, so a
  // `~~NOR1~~` number reaches the URL the format_unavailable notice names.
  it('reads back a ~~NOR1~~ document number inside a format_unavailable URL', async () => {
    const result = await runToolContract(risGetDocument, {
      application: 'Mrp',
      document_number: '~~NOR1~~',
      format: 'html',
    });

    const notice = expectNoticeReadBack(result);
    expect(notice).toContain('https://ogd.ris.bka.gv.at/Dokumente/Mrp/~~NOR1~~/~~NOR1~~.pdf');
    expect(notice).not.toContain('\\');
  });

  // Escaping changes nothing in a notice with no Markdown-active characters, so its trailer
  // stays byte-identical to the framework's own block quote.
  it('renders a plain notice exactly as the framework default does', async () => {
    const result = await runToolContract(risGetDocument, {
      application: 'Upts',
      document_number: 'UPTS_2026_1',
      format: 'html',
    });

    const notice = expectNoticeReadBack(result);
    expect(result.content[1]).toEqual({ type: 'text', text: `\n\n> ${notice}` });
  });

  it('keeps a multi-line name with line-leading block markers inside the block quote', async () => {
    const name = `${HOSTILE_TEXT.multiLineTitle}\n${HOSTILE_TEXT.blockMarkers}`;
    const result = await call(ARTIKEL_SECTIONS_HTML, { ...REGV, sections: [name] });

    expect(expectNoticeReadBack(result)).toContain(`"${name}" named no section`);
  });

  // The cut counts code points, so a name outside the BMP is never split inside a character.
  it('quotes long caller names shortened, on both surfaces', async () => {
    const long = '𝔄'.repeat(121);
    const exact = 'y'.repeat(120);
    const result = await call(ARTIKEL_SECTIONS_HTML, { ...REGV, sections: [long, exact] });

    expect(expectNoticeReadBack(result)).toContain(
      `"${'𝔄'.repeat(120)}…", "${exact}" named no section of this document`,
    );
  });

  // Sizes double from the smallest; each is checked before the next is built, and the largest
  // is held to a fixed multiple of the smallest.
  it('quotes long caller names shortened, whatever their length', async () => {
    const CPU_BOUND_MS = 50;
    const doublings = (from: number, to: number) =>
      Array.from({ length: Math.log2(to / from) + 1 }, (_, i) => from * 2 ** i);
    const shapes: readonly { make: (n: number) => string; sizes: number[] }[] = [
      { make: (n) => '1'.repeat(n), sizes: doublings(5_000, 320_000) },
      { make: (n) => `${'§1 x'.repeat(n / 4)}\ny`, sizes: doublings(640, 40_960) },
      { make: (n) => `x${'  \r\n'.repeat(n / 4)}`, sizes: doublings(640, 40_960) },
      { make: (n) => `a${' '.repeat(n)}b`, sizes: doublings(640, 40_960) },
    ];
    /** The least thread CPU time, in ms, of three calls whose one unmatched name is `name`. */
    const cpuMs = async (name: string) => {
      let least = Number.POSITIVE_INFINITY;
      for (let run = 0; run < 3; run++) {
        const start = process.threadCpuUsage();
        const result = await call(ARTIKEL_SECTIONS_HTML, { ...REGV, sections: [name] });
        const used = process.threadCpuUsage(start);
        expect(result.structuredContent).toMatchObject({ kind: 'outline' });
        least = Math.min(least, (used.user + used.system) / 1000);
      }
      return least;
    };

    await cpuMs('Artikel 9999');
    for (const [shape, { make, sizes }] of shapes.entries()) {
      const costs: number[] = [];
      for (const n of sizes) {
        const cost = await cpuMs(make(n));
        expect(cost, `shape ${shape}, ${n}`).toBeLessThan(CPU_BOUND_MS);
        costs.push(cost);
      }
      expect(sizes.at(-1)! / sizes[0]!).toBe(64);
      expect(costs.at(-1)! / costs[0]!, `shape ${shape}`).toBeLessThan(256);
    }
  });

  // A notice names a document only through URLs built from document_number, which is held to
  // the RIS character set (letters, digits, `_ . ~ -`) before any URL exists.
  it('rejects a document_number outside the RIS character set before a notice names it', async () => {
    for (const documentNumber of ['UPTS 2026 1', 'UPTS 2026_1', 'UPTS_2026_1\t', 'UPTS　2026']) {
      const error = await contractError(risGetDocument, {
        application: 'Upts',
        document_number: documentNumber,
        format: 'html',
      });
      expect(error.data?.reason, JSON.stringify(documentNumber)).toBe('invalid_addressing');
    }
  });

  it.each([
    [
      'an over-budget xml rendition (kind: link)',
      `<Dokument>${'B'.repeat(50_000)}</Dokument>`,
      'xml',
    ],
    ['an under-budget html rendition (kind: full)', SR_ONLY_HTML, 'html'],
  ] as const)('reads back the selector-ignored notice on %s', async (_label, text, format) => {
    const result = await call(text, { ...REGV, format, sections: [NAME] });

    const notice = expectNoticeReadBack(result);
    expect(notice).toContain('sections:[…] was ignored');
    expect(notice).toContain(`"${NAME}" could not be resolved`);
  });

  it.each([
    [
      'a section outline',
      () =>
        call(oversizedArticlesHtml(), { document_number: 'NOR40262691', application: 'BrKons' }),
    ],
    [
      'a window outline',
      () =>
        call(headingFreeDecisionHtml(400), {
          document_number: 'JJT_20260101_BVWG_001',
          application: 'Bvwg',
        }),
    ],
    [
      'a kind: link result',
      () =>
        call(`<Dokument>${'B'.repeat(50_000)}</Dokument>`, {
          document_number: 'NOR40262691',
          application: 'BrKons',
          format: 'xml',
        }),
    ],
    [
      'an authentic_pdf_only application',
      () =>
        runToolContract(risGetDocument, {
          document_number: 'BVB_BU_JE_20260703_9',
          application: 'Bvb',
          format: 'html',
        }),
    ],
    [
      'a pdf_only application',
      () =>
        runToolContract(risGetDocument, {
          document_number: 'UPTS_2026_1',
          application: 'Upts',
          format: 'html',
        }),
    ],
    [
      'a metadata-only application',
      () =>
        runToolContract(risGetDocument, {
          document_number: 'NOR12345',
          application: 'BgblAlt',
          format: 'xml',
        }),
    ],
  ])('reads back the notice on %s as one block quote', async (_label, run) => {
    expectNoticeReadBack(await run());
  });
});

describe('selectDocumentSections', () => {
  const markdown = ['## Artikel 1\n\nxONEx', `## Artikel 2\n\n${'xTWOx '.repeat(40)}`].join('\n\n');

  it('reports matched text, unmatched names, and the largest-first roster', () => {
    const selection = selectDocumentSections(markdown, ['Artikel 2', 'Artikel 7'], 'markdown');
    expect(selection.text).toContain('xTWOx');
    expect(selection.text).not.toContain('xONEx');
    expect(selection.unmatched).toEqual(['Artikel 7']);
    expect(selection.roster).toBe('section');
    // Largest first — Artikel 2 carries the bigger body.
    expect(selection.available.map((section) => section.name)).toEqual(['Artikel 2', 'Artikel 1']);
  });

  it('reports an empty text and every requested name when nothing matches', () => {
    const selection = selectDocumentSections(
      markdown,
      ['Artikel 7', 'Artikel 7', 'Anlage 1'],
      'markdown',
    );
    expect(selection.text).toBe('');
    // Deduplicated, in the order requested.
    expect(selection.unmatched).toEqual(['Artikel 7', 'Anlage 1']);
    expect(selection.available).toHaveLength(2);
  });

  it('reports an empty roster for under-budget text with no structural headings', () => {
    const selection = selectDocumentSections('kein Titel', ['Artikel 1'], 'markdown');
    expect(selection.available).toEqual([]);
    expect(selection.text).toBe('');
    expect(selection.unmatched).toEqual(['Artikel 1']);
    expect(selection.roster).toBeUndefined();
  });

  // The over-budget counterpart of the case above: the same heading-free shape is addressable
  // once it crosses the budget, and it resolves through the same roster the outline advertises.
  it('reports a window roster for over-budget text with no structural headings', () => {
    const text = `${'Der Beschwerdeführer brachte vor.\n'.repeat(2000)}`;
    const selection = selectDocumentSections(text, ['Part 2 of 2'], 'markdown');

    expect(selection.roster).toBe('window');
    expect(selection.available.map((entry) => entry.name).sort()).toEqual([
      'Part 1 of 2',
      'Part 2 of 2',
    ]);
    expect(selection.unmatched).toEqual([]);
    expect(selection.text).not.toBe('');
    expect(new TextEncoder().encode(selection.text).length).toBe(
      selection.available.find((entry) => entry.name === 'Part 2 of 2')?.bytes,
    );
  });

  it('never windows a raw rendition, however far over the budget', () => {
    const text = `${'<p>Nutzdaten</p>\n'.repeat(4000)}`;
    expect(new TextEncoder().encode(text).length).toBeGreaterThan(OUTLINE_BUDGET_BYTES);
    for (const format of ['html', 'xml'] as const) {
      expect(addressableSections(text, format)).toEqual([]);
      expect(selectDocumentSections(text, ['Part 1 of 2'], format).available).toEqual([]);
    }
  });

  // A quoted § 5 comes first, so 0.6.1 named it "Artikel 1 § 5" and the act's own § 5
  // "Artikel 1 § 5 (2)"; the outline names the act's own one "Artikel 1 § 5".
  const amending = [
    '## Artikel 1',
    '1. § 5 lautet:',
    '„',
    '### § 5',
    'zitierter fünfter“',
    '### § 5',
    'eigener fünfter',
  ].join('\n');

  it('resolves a quoted heading’s former name when the roster has no such entry', () => {
    const selection = selectDocumentSections(
      `${amending}\n## Artikel 2\n„\n### § 7\nsieben“`,
      ['Artikel 2 § 7', 'Artikel 9'],
      'markdown',
    );
    expect(selection.text).toBe('### § 7\nsieben');
    expect(selection.quoted).toEqual([{ name: 'Artikel 2 § 7', within: 'Artikel 2' }]);
    expect(selection.unmatched).toEqual(['Artikel 9']);
    expect(selection.available.map((entry) => entry.name)).not.toContain('Artikel 2 § 7');
  });

  it('lets an outline entry win over a quoted heading’s former name it collides with', () => {
    const selection = selectDocumentSections(amending, ['Artikel 1 § 5'], 'markdown');
    expect(selection.text).toBe('### § 5\neigener fünfter');
    expect(selection.quoted).toEqual([]);

    // The suffixed name 0.6.1 gave the act's own § 5 names no quoted heading.
    const former = selectDocumentSections(amending, ['Artikel 1 § 5 (2)'], 'markdown');
    expect(former.text).toBe('');
    expect(former.quoted).toEqual([]);
    expect(former.unmatched).toEqual(['Artikel 1 § 5 (2)']);
  });

  it('names no quoting entry where the document has no roster', () => {
    const selection = selectDocumentSections(
      'Vorspann\n„\n### § 3\ndrei“\nEnde',
      ['§ 3'],
      'markdown',
    );
    expect(selection.available).toEqual([]);
    expect(selection.text).toBe('### § 3\ndrei');
    expect(selection.quoted).toEqual([{ name: '§ 3', within: undefined }]);
  });

  // 0.6.2 read headings at column 0 only and numbered every repeat ` (n)`; a name its outline
  // listed that this one does not selects the passage it selected then (#112).
  const bilingual = '## § 1\nDE\n## § 1\nEN\n## § 2\nDE2\n## § 2\nEN2';

  it('resolves a name 0.6.2’s outline listed to its passage, naming the entry holding it', () => {
    const selection = selectDocumentSections(bilingual, ['§ 2 (2)', '§ 1 (2)'], 'markdown');
    expect(selection.text).toBe('## § 1\nEN\n## § 2\nEN2');
    expect(selection.former).toEqual([
      { name: '§ 1 (2)', entries: ['§ 1'] },
      { name: '§ 2 (2)', entries: ['§ 2'] },
    ]);
    expect(selection.unmatched).toEqual([]);
    expect(selection.quoted).toEqual([]);
    expect(selection.available.map((entry) => entry.name)).toEqual(['§ 2', '§ 1']);
  });

  it('names every entry a former passage now overlaps', () => {
    const markdown = '## § 7\nDE\n## § 7\nEN\n ## § 7a\nDE7a\n## § 8\nacht';
    const selection = selectDocumentSections(markdown, ['§ 7 (2)'], 'markdown');
    expect(selection.text).toBe('## § 7\nEN\n ## § 7a\nDE7a\n');
    expect(selection.former).toEqual([{ name: '§ 7 (2)', entries: ['§ 7', '§ 7a'] }]);

    // The entry carrying a name wins over the passage 0.6.2 gave it.
    const entry = selectDocumentSections(markdown, ['§ 7'], 'markdown');
    expect(entry.text).toBe('## § 7\nDE\n## § 7\nEN\n');
    expect(entry.former).toEqual([]);
  });

  it('follows a § an indented article now qualifies', () => {
    const selection = selectDocumentSections(
      '## § 1\neins\n ## Artikel 2\n## § 1\nzwei',
      ['§ 1 (2)'],
      'markdown',
    );
    expect(selection.text).toBe('## § 1\nzwei');
    expect(selection.former).toEqual([{ name: '§ 1 (2)', entries: ['Artikel 2 § 1'] }]);
  });

  // In 0.6.2 the act's own § 1 (2) was an entry, which beat the quoted heading 0.6.1 had named so.
  it('prefers 0.6.2’s entry over a quoted heading’s 0.6.1 name', () => {
    const markdown = '## § 1\neins\n„\n## § 1\nzitiert“\n## § 2\nzwei\n## § 1\nwieder';
    expect(quotedHeadings(markdown).map((heading) => heading.name)).toEqual(['§ 1 (2)']);
    const selection = selectDocumentSections(markdown, ['§ 1 (2)'], 'markdown');
    expect(selection.text).toBe('## § 1\nwieder');
    expect(selection.former).toEqual([{ name: '§ 1 (2)', entries: ['§ 1 [2]'] }]);
    expect(selection.quoted).toEqual([]);
  });

  it('returns a former passage where merging leaves no roster, naming no entry', () => {
    const selection = selectDocumentSections('## § 1\nDE\n## § 1\nEN', ['§ 1 (2)'], 'markdown');
    expect(selection.available).toEqual([]);
    expect(selection.text).toBe('## § 1\nEN');
    expect(selection.former).toEqual([{ name: '§ 1 (2)', entries: [] }]);
  });

  // 0.6.2 windowed a document with fewer than two §/Artikel/Anlage entries; one with headings of
  // its own is outlined by them now, and a window name copied from 0.6.2 selects its window (#117).
  it('selects a window 0.6.2 listed, naming the heading entries it overlaps', () => {
    const notes = (lines: number) => 'Die Bestimmung dient der Umsetzung.\n'.repeat(lines);
    const markdown = `# Zu Z 1\n${notes(500)}# Zu Z 2\n${notes(600)}# Zu Z 3\n${notes(900)}`;
    const windows = windowDocument(markdown, OUTLINE_BUDGET_BYTES);
    expect(windows.map((window) => window.name)).toEqual(['Part 1 of 2', 'Part 2 of 2']);

    const selection = selectDocumentSections(markdown, ['Part 2 of 2'], 'markdown');
    expect(selection.roster).toBe('heading');
    expect(selection.text).toBe(windows[1]?.text);
    expect(selection.former).toEqual([{ name: 'Part 2 of 2', entries: ['Zu Z 2', 'Zu Z 3'] }]);
    expect(selection.unmatched).toEqual([]);
    // A heading roster is a reading sequence, so it keeps document order, as windows do.
    expect(selection.available.map((entry) => entry.name)).toEqual(['Zu Z 1', 'Zu Z 2', 'Zu Z 3']);

    const unlisted = selectDocumentSections(markdown, ['Part 3 of 3'], 'markdown');
    expect(unlisted.former).toEqual([]);
    expect(unlisted.unmatched).toEqual(['Part 3 of 3']);
    // Available entries expose only name and bytes (no internal span fields).
    expect(
      unlisted.available.every((entry) => Object.keys(entry).sort().join(',') === 'bytes,name'),
    ).toBe(true);

    // Selecting a heading entry together with an overlapping 0.6.2 window emits each byte once.
    const combined = selectDocumentSections(markdown, ['Zu Z 2', 'Part 2 of 2'], 'markdown');
    expect(combined.former).toEqual([{ name: 'Part 2 of 2', entries: ['Zu Z 2', 'Zu Z 3'] }]);
    expect(combined.unmatched).toEqual([]);
    expect(combined.text).toBe(markdown.slice(markdown.indexOf('# Zu Z 2')));
  });

  // A single over-budget line produces fewer windows than ceil(total / budget), so formerEntries
  // must resolve Part n of N against the real window count rather than short-circuiting on N.
  it('resolves a 0.6.2 window name when an over-budget line yields fewer parts than ceil(total / budget)', () => {
    const markdown = `# H1 ${'x'.repeat(120_000)}\n# H2`;
    const windows = windowDocument(markdown, OUTLINE_BUDGET_BYTES);
    expect(windows.map((window) => window.name)).toEqual(['Part 1 of 2', 'Part 2 of 2']);

    const selection = selectDocumentSections(markdown, ['Part 2 of 2'], 'markdown');
    expect(selection.roster).toBe('heading');
    expect(selection.text).toBe(windows[1]?.text);
    expect(selection.former).toEqual([{ name: 'Part 2 of 2', entries: ['H2'] }]);
    expect(selection.unmatched).toEqual([]);
  });

  // Closing `#` runs after markers still classify as statutory, while a leading NBSP prevents
  // MARKER from matching in segmentDocument.
  it('handles closing # runs and leading NBSP on marker headings consistently', () => {
    const withClosing = '## § 1 ##\nText 1\n## § 2 ##\nText 2\n## \u00A0§ 3\nText 3';
    expect(segmentDocument(withClosing).map((entry) => entry.name)).toEqual(['§ 1', '§ 2']);
  });

  // 0.6.2 listed a lone heading as no entry: it returned the document whole, or windowed it.
  it('selects no passage for a lone heading 0.6.2’s outline never listed', () => {
    const selection = selectDocumentSections('## § 1 Titel\nText', ['§ 1 T'], 'markdown');
    expect(selection.former).toEqual([]);
    expect(selection.text).toBe('');
    expect(selection.unmatched).toEqual(['§ 1 T']);
  });
});

describe('windowDocument', () => {
  /** Heading-free prose of roughly `bytes` UTF-8 bytes, one sentence per line. */
  function prose(bytes: number): string {
    const line = 'Der Beschwerdeführer brachte vor, dass die Behörde geirrt habe.\n';
    return line.repeat(Math.ceil(bytes / new TextEncoder().encode(line).length));
  }

  it('returns nothing under the budget', () => {
    expect(windowDocument(prose(1_000), OUTLINE_BUDGET_BYTES)).toEqual([]);
  });

  it('returns nothing for text with no line break to cut on', () => {
    expect(windowDocument('A'.repeat(100_000), OUTLINE_BUDGET_BYTES)).toEqual([]);
    // A single over-budget line ending in a trailing newline still has only one non-empty slice.
    expect(windowDocument(`${'A'.repeat(100_000)}\n`, OUTLINE_BUDGET_BYTES)).toEqual([]);
  });

  it('concatenates windows back to text identically when there is no trailing newline', () => {
    const text = prose(90_000).slice(0, -1);
    const total = new TextEncoder().encode(text).length;
    const windows = windowDocument(text, OUTLINE_BUDGET_BYTES);
    expect(windows.length).toBeGreaterThanOrEqual(2);
    expect(windows.map((window) => window.text).join('')).toBe(text);
    expect(windows.reduce((sum, window) => sum + window.bytes, 0)).toBe(total);
    for (const window of windows) {
      expect(window.bytes).toBe(new TextEncoder().encode(window.text).length);
    }
  });

  it.each([41_000, 90_000, 206_425, 594_555])(
    'cuts %d bytes into even windows that all fit the budget',
    (size) => {
      const text = prose(size);
      const total = new TextEncoder().encode(text).length;
      const windows = windowDocument(text, OUTLINE_BUDGET_BYTES);

      expect(windows.length).toBeGreaterThanOrEqual(Math.ceil(total / OUTLINE_BUDGET_BYTES));
      // The property the budget exists for: no window is itself too large to return.
      for (const window of windows) expect(window.bytes).toBeLessThanOrEqual(OUTLINE_BUDGET_BYTES);
      // Nothing dropped, nothing double-counted — the windows are the document.
      expect(windows.reduce((sum, window) => sum + window.bytes, 0)).toBe(total);
      expect(windows.map((window) => window.text).join('')).toBe(text);
      // Named in document order, so the outline's largest-first sort stays readable.
      expect(windows.map((window) => window.name)).toEqual(
        windows.map((_, i) => `Part ${i + 1} of ${windows.length}`),
      );
      // Even, not fill-then-runt: the smallest window is close to the largest.
      const sizes = windows.map((window) => window.bytes);
      expect(Math.min(...sizes)).toBeGreaterThan(Math.max(...sizes) * 0.8);
    },
  );

  // Snapping to the next line break overshoots the even target by up to one line, so a
  // document sitting just under `count × budget` and carrying long lines lands a window over
  // it — measured live on a 594,555-byte Erv translation whose longest line is 3,427 bytes.
  // The count rises until every window fits rather than shipping one over the budget.
  it('adds a window rather than letting the even split overshoot the budget', () => {
    // 166 × 3,606 B = 598,596 B — 15 even windows of 39,906 B, each of which snaps up to
    // 43,272 B on the next line break. Sixteen windows of 37,412 B fit.
    const line = `${'Der Beschwerdeführer brachte vor. '.repeat(103)}\n`;
    const text = line.repeat(166);
    const total = new TextEncoder().encode(text).length;
    const windows = windowDocument(text, OUTLINE_BUDGET_BYTES);

    expect(windows.length).toBeGreaterThan(Math.ceil(total / OUTLINE_BUDGET_BYTES));
    expect(Math.max(...windows.map((window) => window.bytes))).toBeLessThanOrEqual(
      OUTLINE_BUDGET_BYTES,
    );
    expect(windows.reduce((sum, window) => sum + window.bytes, 0)).toBe(total);
  });

  // A line longer than the budget cannot be split without cutting mid-line, which would put
  // the boundary somewhere the caller cannot see. It sits alone in a window that goes over,
  // and the count stops rising there — no count makes that line fit, so a retry that keeps
  // going has no fixed point and shreds the rest of the document into one-line windows.
  it.each([40_000, 50_000, 120_000])(
    'isolates a %d-byte line in its own window and stops raising the count',
    (lineSize) => {
      const text = `${'x'.repeat(lineSize)}\n${prose(50_000)}`;
      const total = new TextEncoder().encode(text).length;
      const windows = windowDocument(text, OUTLINE_BUDGET_BYTES);

      expect(windows).toHaveLength(Math.ceil(total / OUTLINE_BUDGET_BYTES));
      expect(windows[0]?.text).toBe(`${'x'.repeat(lineSize)}\n`);
      // Only the unsplittable line is over budget; every other window fits.
      expect(windows.slice(1).every((w) => w.bytes <= OUTLINE_BUDGET_BYTES)).toBe(true);
      expect(windows.map((window) => window.text).join('')).toBe(text);
    },
  );

  // The shape that made the retry degenerate: many small lines behind one it cannot split.
  it('does not shred a long document around a single over-budget line', () => {
    const text = `${'x'.repeat(60_000)}\n${'kurze Zeile.\n'.repeat(50_000)}`;
    const total = new TextEncoder().encode(text).length;
    const windows = windowDocument(text, OUTLINE_BUDGET_BYTES);

    expect(windows.length).toBeLessThan(2 * Math.ceil(total / OUTLINE_BUDGET_BYTES));
    expect(windows.reduce((sum, window) => sum + window.bytes, 0)).toBe(total);
    expect(windows.filter((window) => window.bytes > OUTLINE_BUDGET_BYTES)).toHaveLength(1);
  });

  // Sizes are counted, not encoded: an astral character is four bytes, and a lone surrogate the
  // three of the U+FFFD that encoding writes for it.
  it('sizes windows exactly as UTF-8 encodes them, surrogates included', () => {
    const text = 'Österreich 𝔄 § \uD800 \uDC00 x\n'.repeat(3_000);
    const windows = windowDocument(text, OUTLINE_BUDGET_BYTES);
    expect(windows.length).toBeGreaterThanOrEqual(2);
    expect(windows.reduce((sum, window) => sum + window.bytes, 0)).toBe(
      new TextEncoder().encode(text).length,
    );
    for (const window of windows) {
      expect(window.bytes).toBe(new TextEncoder().encode(window.text).length);
    }
  });

  it('prefers §/Artikel/Anlage sections over windows when the markdown has both', () => {
    const text = ['## Artikel 1', prose(30_000), '## Artikel 2', prose(30_000)].join('\n');
    const roster = addressableSections(text, 'markdown');
    expect(roster.map((entry) => entry.kind)).toEqual(['section', 'section']);
    expect(roster.map((entry) => entry.name)).toEqual(['Artikel 1', 'Artikel 2']);
  });
});

describe('layoutLabelledItem', () => {
  it('joins a label on its own line to its text and indents the item’s own lines', () => {
    const content = '6.\n\nArt. 16 gilt.  \n\n    a) erstens\n    b) zweitens\nSchlussteil.  ';
    expect(layoutLabelledItem(content, '  ', '    ', true)).toBe(
      '6. Art. 16 gilt.  \n    a) erstens  \n    b) zweitens  \n  Schlussteil.',
    );
  });

  it('keeps a label alone when a nested list follows it directly', () => {
    expect(layoutLabelledItem('(1)\n\n  1. erstens', '', '  ', false)).toBe('(1)  \n  1. erstens');
    expect(layoutLabelledItem('a)\n\n    aa) erstens', '  ', '    ', true)).toBe(
      'a)  \n    aa) erstens',
    );
  });

  it('ends every line but the last in exactly one hard break', () => {
    expect(
      layoutLabelledItem('1.\nSatz eins. \nSatz zwei.   \n\n\n(Anm.: x)', '', '  ', true),
    ).toBe('1. Satz eins.  \nSatz zwei.  \n(Anm.: x)');
  });
});

describe('resolveOrdinalEscapes', () => {
  const MARK = '\uD800';

  it('keeps the escape at a line start, drops it everywhere else', () => {
    expect(
      resolveOrdinalEscapes(`30${MARK}. Juli\nam 8${MARK}. Juli\n  1${MARK}. x\n| 82${MARK}. B |`),
    ).toBe('30\\. Juli\nam 8. Juli\n  1\\. x\n| 82. B |');
  });

  it('leaves every backslash it did not mark', () => {
    const text = '1\\. roh\nPfad 1\\\\. Teil\n`2\\. x`';
    expect(resolveOrdinalEscapes(text)).toBe(text);
  });

  it('keeps the escape behind blockquote and list markers, where a list item still starts', () => {
    expect(
      resolveOrdinalEscapes(
        `* 1${MARK}. a\n+ 2${MARK}. b\n- 3${MARK}. c\n> 4${MARK}. d\n> > 5${MARK}. e\n1. 6${MARK}. f\n1) 7${MARK}. g\n  * 8${MARK}. h`,
      ),
    ).toBe('* 1\\. a\n+ 2\\. b\n- 3\\. c\n> 4\\. d\n> > 5\\. e\n1. 6\\. f\n1) 7\\. g\n  * 8\\. h');
  });

  it('drops the escape behind a heading, a table pipe, a litera, or an Absatz label', () => {
    expect(
      resolveOrdinalEscapes(`## 1${MARK}. a\n| 2${MARK}. b |\na) 3${MARK}. c\n(1) 4${MARK}. d`),
    ).toBe('## 1. a\n| 2. b |\na) 3. c\n(1) 4. d');
  });

  // U+10000–U+103FF encode with U+D800 as their high surrogate.
  it('never touches the high surrogate of a character in U+10000–U+103FF', () => {
    const text = `1\u{10000} a\n2\u{10330}. b\nc 3\u{103FF}`;
    expect(resolveOrdinalEscapes(text)).toBe(text);
    expect(resolveOrdinalEscapes(`1${MARK}. \u{10000}\nx 2${MARK}. \u{10330}`)).toBe(
      `1\\. \u{10000}\nx 2. \u{10330}`,
    );
  });
});

// Both run over a whole rendition (to ~200 KB of markdown) or one list item's share of it.
describe('markdown post-passes — time on adversarial input', { timeout: 0 }, () => {
  const SIZES = [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 320_000];
  /** Bound on one call at 320,000 characters; linear work there takes about a millisecond. */
  const BOUND_MS = 50;

  /** Thread-CPU milliseconds of one call, the fastest of three samples of ≥ 10 ms each. */
  function cpuMs(run: () => void): number {
    let best = Number.POSITIVE_INFINITY;
    for (let sample = 0; sample < 3; sample++) {
      const start = process.threadCpuUsage();
      let runs = 0;
      let ms = 0;
      do {
        run();
        runs++;
        const { user, system } = process.threadCpuUsage(start);
        ms = (user + system) / 1_000;
      } while (ms < 10);
      best = Math.min(best, ms / runs);
    }
    return best;
  }

  /** Time `run` on each doubling size, bounding every size before the next, then the span. */
  function expectLinear(make: (size: number) => string, run: (input: string) => unknown): void {
    const times: number[] = [];
    for (const size of SIZES) {
      const input = make(size);
      const ms = cpuMs(() => run(input));
      expect(ms, `${size} characters`).toBeLessThan(BOUND_MS);
      times.push(ms);
    }
    expect((times.at(-1) ?? 0) / (times[0] ?? 1)).toBeLessThan(256);
  }

  const MARK = '\uD800';
  it.each<[string, (size: number) => string]>([
    ['a long digit run with no mark', (size) => '1'.repeat(size)],
    [
      'a whitespace run, then digits, with no mark',
      (size) => `${' '.repeat(size / 2)}${'1'.repeat(size / 2)}`,
    ],
    ['indented digits on every line, no mark', (size) => '\n  12'.repeat(size / 5)],
    ['marks inside running text', (size) => `a 1${MARK}. `.repeat(size / 6)],
    ['marks at every line start', (size) => `\n1${MARK}. x`.repeat(size / 6)],
    // `\r`, U+2028, and U+2029 end a line for a multiline `^`, so a scan anchored that way
    // re-reads the rest of the run from every position in it.
    ['a carriage-return run', (size) => '\r'.repeat(size)],
    ['a line-separator run', (size) => String.fromCharCode(0x2028).repeat(size)],
    ['nested list markers on one line, no mark', (size) => `${'> 1. '.repeat(size / 5)}x`],
  ])('resolveOrdinalEscapes stays linear on %s', (_shape, make) => {
    expectLinear(make, resolveOrdinalEscapes);
  });

  // The converter's own escape pass runs over every text node of the rendition.
  const RENDITION_URL = 'https://ogd.ris.bka.gv.at/Dokumente/RegV/REGV_X/Anlagen_0001_X.html';

  it('toMarkdown stays linear on a long digit run', () => {
    expectLinear(
      (size) => `<p>${'1'.repeat(size)}</p>`,
      (html) => toMarkdown(html, RENDITION_URL),
    );
  });

  // An image reference turns on the image-only check over the whole markdown. Each shape tops
  // out at 64,000 characters; the digit run above carries the full span.
  it.each<[string, (size: number) => string]>([
    [
      'one image, then one long line',
      (size) => `<img src="/a.gif" /><p>${'§1 x'.repeat(size / 20)}\ny</p>`,
    ],
    [
      'one image, then line breaks throughout',
      (size) => `<img src="/a.gif" /><pre>${'  \r\n'.repeat(size / 20)}</pre>`,
    ],
  ])('toMarkdown stays linear on %s', (_shape, make) => {
    expectLinear(make, (html) => toMarkdown(html, RENDITION_URL));
  });

  it.each<[string, (size: number) => string]>([
    ['one long line', (size) => 'x'.repeat(size)],
    ['a whitespace run with no text', (size) => ' '.repeat(size)],
    ['blank and whitespace-only lines', (size) => ' \n\n'.repeat(size / 3)],
    ['short own lines', (size) => 'Text\n'.repeat(size / 5)],
    ['nested item lines', (size) => '    a) x\n'.repeat(size / 9)],
  ])('layoutLabelledItem stays linear on %s', (_shape, make) => {
    expectLinear(make, (input) => layoutLabelledItem(`1.\n${input}`, '  ', '    ', true));
  });

  // segmentDocument pairs every „ and “ in the markdown to keep quoted headings in place.
  it.each<[string, (size: number) => string]>([
    ['a long digit run', (size) => '1'.repeat(size)],
    ['openers that never close', (size) => '„'.repeat(size)],
    ['closers that open nothing', (size) => '“'.repeat(size)],
    [
      'nested openers, then their closers',
      (size) => `${'„'.repeat(size / 2)}${'“'.repeat(size / 2)}`,
    ],
    [
      'a heading after every run of unclosed openers',
      (size) => `${'„'.repeat(16)}\n## § 1\n`.repeat(size / 24),
    ],
    ['a quoted heading in every closed pair', (size) => '„\n## § 1\n“'.repeat(size / 10)],
    ['one long line ending in a break', (size) => `${'§1 x'.repeat(size / 4)}\ny`],
    ['line breaks throughout', (size) => `x${'  \r\n'.repeat(size / 4)}`],
    // The heading pattern reads up to three spaces before the `#`, merges a heading into the
    // entry it repeats, and numbers a name repeated apart.
    ['indented twins of one name throughout', (size) => '   ### § 1.\n'.repeat(size / 12)],
    ['one name repeated apart throughout', (size) => '## § 1\n## § 2\n'.repeat(size / 14)],
    ['four-space lines that are no heading', (size) => '    ## § 1\n'.repeat(size / 11)],
    ['three-space lines with no hash', (size) => '   \n'.repeat(size / 4)],
    ['a § opener, then a blank run', (size) => `   ## §${' '.repeat(size)}x`],
    ['an Art. opener, then a numeral run', (size) => `   ## Art. ${'I'.repeat(size)}`],
    ['an Anlage opener, then a blank run', (size) => `   ## Anlage${' '.repeat(size)}`],
    [
      'indented openers with a blank run on every line',
      (size) =>
        `\n ## §${' '.repeat(28)}x\n  ## Art.${' '.repeat(28)}\n   ## Anlage${' '.repeat(28)}`.repeat(
          size / 108,
        ),
    ],
    // Every ATX heading is read now, its text trimmed and a closing # run dropped (#117).
    ['a hash, then a blank run', (size) => `# ${' '.repeat(size)}`],
    ['a heading, then a long # run', (size) => `# x ${'#'.repeat(size)}`],
    ['a run of hash and carriage return', (size) => '#\r'.repeat(size / 2)],
    ['a heading on every line', (size) => '## Zu Z 1\n'.repeat(size / 10)],
    ['seven-hash lines', (size) => '####### x\n'.repeat(size / 10)],
    ['a § marker, then a blank run and a word', (size) => `## § 1${' '.repeat(size)}Abs. 2`],
  ])('segmentDocument stays linear on %s', (_shape, make) => {
    expectLinear(make, segmentDocument);
  });

  // The heading roster fires over the budget only, so every shape here opens with ~40 KB of
  // preamble; it names, merges, numbers, and windows the headings after it (#117).
  const PREAMBLE = 'Vorbemerkung.\n'.repeat(2_900);
  it.each<[string, (size: number) => string]>([
    [
      'twins of two names throughout',
      (size) => `${PREAMBLE}${'## A\nx\n## A\ny\n## B\nx\n## B\ny\n'.repeat(size / 32)}`,
    ],
    [
      'two names repeated apart throughout',
      (size) => `${PREAMBLE}${'## A\nx\n## B\nx\n'.repeat(size / 16)}`,
    ],
    [
      'a numbered chain every repeat must skip',
      (size) =>
        `${PREAMBLE}${Array.from({ length: size / 20 }, (_, i) => `## A [${i + 2}]\nx\n`).join('')}${'## A\nx\n## B\nx\n'.repeat(size / 32)}`,
    ],
    [
      'one entry over the budget',
      (size) => `${PREAMBLE}## A\nx\n## B\n${'Satz.\n'.repeat(size / 6)}`,
    ],
    [
      'empty headings throughout',
      (size) => `${PREAMBLE}## A\n## B\n${'#\n## ##\n'.repeat(size / 8)}`,
    ],
  ])('the heading roster stays linear on %s', (_shape, make) => {
    expect(addressableSections(make(SIZES[0] ?? 0), 'markdown')[1]?.kind).toBe('heading');
    expectLinear(make, (markdown) => addressableSections(markdown, 'markdown'));
    // A miss reads 0.6.2's outline too: its window roster, since none of these has two § entries.
    expectLinear(make, (markdown) =>
      selectDocumentSections(markdown, ['Part 9 of 9', 'A [9999999]'], 'markdown'),
    );
  });

  // A name no entry carries reads 0.6.2's outline and 0.6.1's quoted headings as well, three
  // rosters in all, so a heading opens every line pair here rather than every line.
  it.each<[string, (size: number) => string]>([
    [
      'one name repeated apart throughout',
      (size) => '## § 1\nText\n## § 2\nText\n'.repeat(size / 24),
    ],
    ['twins of one name throughout', (size) => '## § 1\nText\n'.repeat(size / 12)],
    [
      'indented headings between column-0 ones',
      (size) => '## § 1\nText\n ## § 2\nText\n'.repeat(size / 25),
    ],
    ['a quoted heading in every closed pair', (size) => '## § 1\n„\n## § 1\n“'.repeat(size / 17)],
    ['one long line ending in a break', (size) => `## § 1\n## § 2\n${'§1 x'.repeat(size / 4)}\ny`],
    ['line breaks throughout', (size) => `## § 1\n## § 2\nx${'  \r\n'.repeat(size / 4)}`],
  ])('a selector miss stays linear on %s', (_shape, make) => {
    expectLinear(make, (markdown) => selectDocumentSections(markdown, ['§ 9 (9)'], 'markdown'));
  });

  // Oversized section expansion walks `scan.headings` with one monotonic pointer across section
  // spans and disambiguates repeated sub-headings via `numberRepeats` (#121).
  const SECTION_PAD = 'Bestimmung.\n'.repeat(3_500);
  it.each<[string, (size: number) => string]>([
    [
      'one oversized section with many inner headings',
      (size) =>
        `## § 1\n${SECTION_PAD}${Array.from({ length: size / 20 }, (_, i) => `### Titel ${i}\nx\n`).join('')}## § 2\nKurz\n`,
    ],
    [
      'one oversized section with repeated sub-headings and a pre-numbered chain',
      (size) =>
        `## § 1\n${SECTION_PAD}${Array.from({ length: size / 24 }, (_, i) => `### A [${i + 2}]\nx\n`).join('')}${'### A\nx\n### B\nx\n'.repeat(size / 32)}## § 2\nKurz\n`,
    ],
    [
      'multiple oversized sections with many inner headings and repeats',
      (size) =>
        `## Artikel 1\n${SECTION_PAD}${'### H1\nx\n### H2\nx\n'.repeat(size / 40)}## Artikel 2\n${SECTION_PAD}${'### H1\nx\n### H2\nx\n'.repeat(size / 40)}## Artikel 3\nKurz\n`,
    ],
  ])('oversized section expansion stays linear on %s', (_shape, make) => {
    const sample = make(SIZES[0] ?? 0);
    expect(
      addressableSections(sample, 'markdown').some((entry) => entry.name.includes(' — ')),
    ).toBe(true);
    expectLinear(make, (markdown) => addressableSections(markdown, 'markdown'));
    expectLinear(make, (markdown) =>
      selectDocumentSections(markdown, ['§ 1', 'Artikel 1', 'Artikel 99'], 'markdown'),
    );
  });

  // quotedHeadings also reads from each quoted heading on to the close of its quotation.
  it.each<[string, (size: number) => string]>([
    ['a quoted heading, then a long digit run', (size) => `„\n## § 1\n${'1'.repeat(size)}“`],
    [
      'a quoted heading, then nested openers and their closers',
      (size) => `„\n## § 1\n${'„'.repeat(size / 2)}${'“'.repeat(size / 2)}“`,
    ],
    [
      'a quoted heading, then openers that never close',
      (size) => `„\n## § 1\n“„\n## § 2\n${'„'.repeat(size)}`,
    ],
    ['a quoted heading in every closed pair', (size) => '„\n## § 1\n“'.repeat(size / 10)],
    [
      'quoted headings in one long quotation',
      (size) => `„${'\n## § 1\nText'.repeat(size / 13)}\n“`,
    ],
    [
      'quoted headings ever deeper, then every closer',
      (size) => `${'„\n## § 1\n'.repeat(size / 20)}${'“'.repeat(size / 20)}`,
    ],
    [
      'a quoted heading, then one long line ending in a break',
      (size) => `„\n## § 1\n${'§1 x'.repeat(size / 4)}\ny“`,
    ],
    [
      'a quoted heading, then line breaks throughout',
      (size) => `„\n## § 1\nx${'  \r\n'.repeat(size / 4)}“`,
    ],
  ])('quotedHeadings stays linear on %s', (_shape, make) => {
    // Every shape quotes a heading, so the scan from it to its quotation's close runs.
    expect(quotedHeadings(make(SIZES[0] ?? 0)).length).toBeGreaterThan(0);
    expectLinear(make, quotedHeadings);
  });
});

describe('risGetDocument — error mapping', () => {
  // The handler's `.catch()` re-maps errors surfaced while resolving/fetching the document
  // onto this tool's declared contract: NotFound becomes document_not_found and
  // ServiceUnavailable becomes upstream_error — each carrying the original message plus
  // reason + recovery on the wire.
  it('maps a fetchDocumentContent NotFound rejection to the document_not_found contract error', async () => {
    fetchDocumentContent.mockRejectedValue(
      notFound('RIS content host returned 404.', { url: 'https://x' }),
    );
    const ctx = createMockContext({ errors: risGetDocument.errors });
    const input = risGetDocument.input.parse({
      document_number: 'NOR40262691',
      application: 'BrKons',
    });
    const err = await captureError(risGetDocument.handler(input, ctx));
    expect(err.code).toBe(JsonRpcErrorCode.NotFound);
    expect(err.data).toMatchObject({ reason: 'document_not_found' });
    expect(err.message).toContain('404');
  });

  it('maps a fetchDocumentContent ServiceUnavailable rejection to the upstream_error contract error', async () => {
    fetchDocumentContent.mockRejectedValue(
      serviceUnavailable('RIS returned HTTP 500 with no error envelope.', { status: 500 }),
    );
    const ctx = createMockContext({ errors: risGetDocument.errors });
    const input = risGetDocument.input.parse({
      document_number: 'NOR40262691',
      application: 'BrKons',
    });
    const err = await captureError(risGetDocument.handler(input, ctx));
    expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(err.data).toMatchObject({ reason: 'upstream_error', retryable: true });
  });

  it('maps a redirect RIS repeats on every fetch to upstream_error, not retryable', async () => {
    fetchDocumentContent.mockRejectedValue(
      serviceUnavailable('RIS at https://ogd.ris.bka.gv.at answered with a redirect loop.', {
        reason: 'too_many_redirects',
        retryable: false,
      }),
    );
    const err = await contractError(risGetDocument, {
      document_number: 'NOR40262691',
      application: 'BrKons',
    });
    expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(err.data).toMatchObject({ reason: 'upstream_error', retryable: false });
    expect(err.data?.recovery).toMatchObject({
      hint: expect.stringMatching(/^Retrying will not help/u),
    });
  });

  it('maps a content-fetch deadline to upstream_timeout with the cold-render recovery', async () => {
    // fetchWithTimeout classifies its own deadline as Timeout, not ServiceUnavailable, so a
    // widened upstream_error guard would report -32000 for it (ctx.fail resolves the code
    // from the contract entry). The deadline also wants its own recovery: the content host
    // keeps rendering afterwards, so the caller should repeat the identical call.
    fetchDocumentContent.mockRejectedValue(
      timeout('fetch GET https://www.ris.bka.gv.at/Dokumente timed out.', {}),
    );
    const err = await contractError(risGetDocument, {
      document_number: 'NOR40262691',
      application: 'BrKons',
    });
    expect(err.code).toBe(JsonRpcErrorCode.Timeout);
    expect(err.data).toMatchObject({ reason: 'upstream_timeout', retryable: true });
    expect(err.data?.recovery).toMatchObject({
      hint: expect.stringContaining('renders a document on first request'),
    });
  });
});

describe('risGetDocument — format() parity', () => {
  it('renders every populated output field in format() text', async () => {
    fetchDocumentContent.mockResolvedValue({
      text: '<p>Hello <b>World</b></p>',
      byteSize: 25,
      url: 'https://www.ris.bka.gv.at/Dokumente/BgblAuth/NOR1/NOR1.html',
    });
    const ctx = createMockContext({ errors: risGetDocument.errors });
    const input = risGetDocument.input.parse({ document_number: 'NOR1', application: 'BgblAuth' });
    const result = await risGetDocument.handler(input, ctx);
    const text = (risGetDocument.format!(result)[0] as { type: 'text'; text: string }).text;
    expect(text).toContain(result.document_number);
    expect(text).toContain(result.application);
    expect(text).toContain(result.binding_status);
    expect(text).toContain(String(result.byte_size));
    expect(text).toContain(result.authentic_pdf_url as string);
    for (const key of ['html', 'pdf', 'rtf', 'xml'] as const) {
      const url = result.content_urls[key];
      if (url !== undefined) expect(text).toContain(url);
    }
    expect(text).toContain('World');
    expect(text).toContain('**Text source:** html');
  });

  // isDocumentNumber admits `~`, and the number is echoed into the heading: a raw
  // `## ~~NOR1~~` renders as strikethrough.
  it.each(['BrKons', 'BgblAuth'] as const)(
    'reads back an echoed ~~NOR1~~ and every URL from content[] (%s, urls_only)',
    async (application) => {
      const result = await runToolContract(risGetDocument, {
        application,
        document_number: '~~NOR1~~',
        format: 'urls_only',
      });
      expect(result.isError).not.toBe(true);
      const record = result.structuredContent as {
        authentic_pdf_url?: string;
        content_urls: Record<string, string>;
        document_number: string;
      };
      expect(record.document_number).toBe('~~NOR1~~');
      const [block] = result.content;
      if (block?.type !== 'text') throw new Error('expected a text block from format()');
      const text = readCommonMark(block.text);
      expect(text.split('\n\n').slice(0, 3)).toEqual([
        '⟨heading_open⟩',
        `~~NOR1~~ (${application})`,
        '⟨heading_close⟩',
      ]);
      expect(text).not.toMatch(/⟨s⟩/u);
      const urls = [...Object.values(record.content_urls), record.authentic_pdf_url ?? []].flat();
      expect(urls.length).toBeGreaterThan(0);
      expect(linkDestinations(block.text).toSorted()).toEqual(urls.toSorted());
    },
  );
});

describe('parseDocumentUrl (errors-as-values)', () => {
  const CONTENT_BASE = 'https://www.ris.bka.gv.at';

  // Every filename shape the live corpus files a companion under. The prefixed ordinal+UUID
  // is the 2026 shape (4,763 of 23,483 companions); the Fabasoft object address is what
  // every record before 2026 carries (18,719); the prefix-less ordinal+UUID appears once.
  it.each([
    ['Materialien_0001_9D11747B_A91B_4FCA_BFD4_3F08E37B1D15.html'],
    ['Anlagen_0002_1A2B3C4D_5E6F_7081_9A0B_C1D2E3F40506.pdf'],
    ['Schreiben_0002_C0BFE98B_E9CD_4ABB_A7C2_A339C59413FB.rtf'],
    ['COO_2026_100_2_1739564.html'],
    ['COO_2026_100_2_17395.xml'],
    ['COO_2026_100_2_1739564.pdf'],
    ['0001_F303A247_1202_45A5_8C35_1B19542E0A7E.html'],
  ])('parses the companion URL %s to its filename stem', (filename) => {
    const parsed = parseDocumentUrl(
      `https://www.ris.bka.gv.at/Dokumente/RegV/REGV_0D93A1E0_FE0C_4A35_AC66_1A875F7B9E39/${filename}`,
      CONTENT_BASE,
    );
    expect(parsed).toEqual({
      application: 'RegV',
      contentName: filename.replace(/\.\w+$/u, ''),
      documentNumber: 'REGV_0D93A1E0_FE0C_4A35_AC66_1A875F7B9E39',
    });
  });

  // Every accepted stem stays free of the characters that would let it address something
  // other than one file inside the already-validated document folder — the second guard in
  // `buildDocumentContentUrl` rejects them again, but nothing reaches it.
  it('accepts no stem carrying a path, encoding, or escape character', () => {
    for (const filename of [
      'Materialien_0001_9D11747B_A91B_4FCA_BFD4_3F08E37B1D15.html',
      'COO_2026_100_2_1739564.html',
      '0001_F303A247_1202_45A5_8C35_1B19542E0A7E.html',
    ]) {
      const parsed = parseDocumentUrl(
        `https://www.ris.bka.gv.at/Dokumente/RegV/REGV_0D93A1E0_FE0C_4A35_AC66_1A875F7B9E39/${filename}`,
        CONTENT_BASE,
      );
      const stem = 'contentName' in parsed ? (parsed.contentName as string) : '';
      expect(stem).not.toBe('');
      expect(stem).toMatch(/^[0-9A-Za-z_]+$/u);
    }
  });

  // The accepted set widens by adding whole anchored shapes, never by matching a prefix or a
  // substring: a filename that merely contains one is still unaddressable, so a caller cannot
  // steer the fetch at an arbitrary file in the folder. `Material-COO_…` is not hypothetical —
  // it is what RIS names the per-record inline formula images, ~55 on every draft record.
  it.each([
    ['Beilagen_0001_9D11747B_A91B_4FCA_BFD4_3F08E37B1D15.html'],
    ['Materialien_0001_9D11747B.html'],
    ['MaterialienX_0001_9D11747B_A91B_4FCA_BFD4_3F08E37B1D15.html'],
    ['..%2F..%2FDokumente%2Fother.html'],
    ['Material-COO_2026_100_2_1739564.html'],
    ['Anlage-COO_2026_100_2_1739564.html'],
    ['COO_2026_100_2_1739564_Temp32a40c13.html'],
    ['COO_2026_100_2.html'],
    ['COO_2026_100_2_1739564_9.html'],
    ['COO_2026_100_2_173956z.html'],
    ['COO.2026.100.2.1739564.html'],
    ['0001_F303A247_1202_45A5_8C35.html'],
  ])('rejects the non-addressable filename %s', (filename) => {
    const parsed = parseDocumentUrl(
      `https://www.ris.bka.gv.at/Dokumente/RegV/REGV_0D93A1E0_FE0C_4A35_AC66_1A875F7B9E39/${filename}`,
      CONTENT_BASE,
    );
    expect(parsed).toHaveProperty('error');
    if ('error' in parsed) expect(parsed.error).toContain('nor one of its companion documents');
  });

  it('rejects a companion stem carrying an extension RIS does not render', () => {
    const parsed = parseDocumentUrl(
      'https://www.ris.bka.gv.at/Dokumente/RegV/REGV_0D93A1E0_FE0C_4A35_AC66_1A875F7B9E39/Materialien_0001_9D11747B_A91B_4FCA_BFD4_3F08E37B1D15.exe',
      CONTENT_BASE,
    );
    expect(parsed).toHaveProperty('error');
    if ('error' in parsed) expect(parsed.error).toContain('RIS rendition extension');
  });

  it('rejects a companion filename with a path segment below it', () => {
    const parsed = parseDocumentUrl(
      'https://www.ris.bka.gv.at/Dokumente/RegV/REGV_0D93A1E0_FE0C_4A35_AC66_1A875F7B9E39/Materialien_0001_9D11747B_A91B_4FCA_BFD4_3F08E37B1D15/payload.html',
      CONTENT_BASE,
    );
    expect(parsed).toHaveProperty('error');
  });

  it('parses main-document rendition URLs (.html/.pdf/.pdfsig) to {application, documentNumber}', () => {
    for (const ext of ['html', 'pdf', 'pdfsig'] as const) {
      const parsed = parseDocumentUrl(
        `https://www.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40262691/NOR40262691.${ext}`,
        CONTENT_BASE,
      );
      expect(parsed).toEqual({ application: 'BrKons', documentNumber: 'NOR40262691' });
    }
  });

  it('returns a value, not a thrown URIError, for a malformed escape in either position', () => {
    for (const url of [
      'https://www.ris.bka.gv.at/Dokumente/Bundesnormen/%ZZ/%ZZ.html',
      'https://www.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40262691/%E0%A4%A.html',
    ]) {
      const parsed = parseDocumentUrl(url, CONTENT_BASE);
      expect(parsed).toHaveProperty('error');
      if ('error' in parsed) expect(parsed.error).toContain('malformed % escape');
    }
  });

  it('parses a folder URL with and without a trailing slash', () => {
    for (const suffix of ['', '/'] as const) {
      const parsed = parseDocumentUrl(
        `https://www.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40262691${suffix}`,
        CONTENT_BASE,
      );
      expect(parsed).toEqual({ application: 'BrKons', documentNumber: 'NOR40262691' });
    }
  });
});
