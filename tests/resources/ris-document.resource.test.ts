/**
 * @fileoverview Tests for the ris://document/{application}/{documentNumber} resource — the
 * markdown-only twin of ris_get_document, backed by the shared `renderDocument` helper,
 * including overflow degradation to a section outline plus a tool-retrieval notice and PDF-only
 * documents read as fenced extracted text. Mocked the same way as the get_document tool suite:
 * `buildDocumentContentUrl` delegates to a real `RisService` instance (pure URL construction),
 * `fetchDocumentContent` and `fetchDocumentBytes` are `vi.fn()`s resolving canned content.
 * @module tests/resources/ris-document.resource.test
 */

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

import {
  configurationError,
  JsonRpcErrorCode,
  McpError,
  notFound,
  serviceUnavailable,
  timeout,
} from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { pdfParser } from '@cyanheads/mcp-ts-core/utils';
import { createWorkerHandler } from '@cyanheads/mcp-ts-core/worker';
import MarkdownIt from 'markdown-it';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { risDocumentResource } from '@/mcp-server/resources/definitions/ris-document.resource.js';
import type { RisContentFormat } from '@/services/ris/ris-service.js';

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

/** The MCP revision the wire reads below speak, in the header and in `params._meta` alike. */
const PROTOCOL_VERSION = '2026-07-28';

/**
 * Read `uri` through the resource factory and return the JSON-RPC error a client receives. A
 * direct `handler(...)` throw carries only what the throw site set; the factory fills the
 * declared reason's `recovery`, so a recovery hint is asserted here.
 */
async function readError(
  uri: string,
): Promise<{ code: number; data?: Record<string, unknown>; message: string }> {
  const worker = createWorkerHandler({
    name: 'ris-austria-mcp-server',
    title: 'ris-austria-mcp-server',
    resources: [risDocumentResource],
  });
  const response = await worker.fetch(
    new Request('http://localhost/mcp', {
      method: 'POST',
      headers: {
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
        'MCP-Protocol-Version': PROTOCOL_VERSION,
        'Mcp-Method': 'resources/read',
        'Mcp-Name': uri,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'resources/read',
        params: {
          uri,
          _meta: {
            'io.modelcontextprotocol/protocolVersion': PROTOCOL_VERSION,
            'io.modelcontextprotocol/clientInfo': { name: 'ris-resource-test', version: '1.0.0' },
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      }),
    }),
    {},
    { waitUntil: () => {}, passThroughOnException: () => {} } as never,
  );
  const text = await response.text();
  const frame = text.split('\n').find((line) => line.startsWith('data:'));
  const reply = JSON.parse(frame === undefined ? text : frame.slice(5)) as {
    error?: { code: number; data?: Record<string, unknown>; message: string };
  };
  if (reply.error === undefined) throw new Error(`expected a JSON-RPC error, got: ${text}`);
  return reply.error;
}

/** HTML whose markdown conversion exceeds the outline budget, split into `## Artikel N` sections. */
function oversizedArticlesHtml(): string {
  const body = (n: number) => `<p>${`xSECTIONx${n}x `.repeat(4000)}</p>`;
  return Array.from({ length: 15 }, (_, i) => `<h2>Artikel ${i + 1}</h2>${body(i + 1)}`).join('\n');
}

beforeEach(() => {
  buildDocumentContentUrl.mockClear();
  fetchDocumentBytes.mockReset();
  fetchDocumentContent.mockReset();
});

/** Read a PDF fixture as bytes. */
function pdfFixture(name: string): Uint8Array {
  return new Uint8Array(readFileSync(new URL(`../fixtures/ris/${name}`, import.meta.url)));
}

/** Serve `pdf` for every PDF fetch — a fresh copy each time, since extraction detaches it. */
function servePdf(pdf: Uint8Array): void {
  fetchDocumentBytes.mockImplementation((url: string) =>
    Promise.resolve({ bytes: new Uint8Array(pdf), url }),
  );
}

/** Serve `text` for every rendition fetch, reporting the URL it was asked for as the URL fetched. */
function serveRendition(text: string): void {
  fetchDocumentContent.mockImplementation((url: string) =>
    Promise.resolve({ text, byteSize: text.length, url }),
  );
}

/** The Avsv announcement folder on the default content host. */
const AVSV_FOLDER = 'https://ogd.ris.bka.gv.at/Dokumente/Avsv/AVSV_2026_0062';

/** Read `ris://document/{application}/{documentNumber}` through the handler. */
async function readDocument(application: string, documentNumber: string): Promise<string> {
  const ctx = createMockContext({
    errors: risDocumentResource.errors,
    uri: new URL(`ris://document/${application}/${documentNumber}`),
  });
  const params = risDocumentResource.params!.parse({ application, documentNumber });
  return (await risDocumentResource.handler(params, ctx)) as string;
}

describe('risDocumentResource — resolves via the shared renderDocument helper', () => {
  it('returns markdown-converted document text for a full-text application', async () => {
    fetchDocumentContent.mockResolvedValue({
      text: '<p>Hello <b>World</b></p>',
      byteSize: 25,
      url: 'https://www.ris.bka.gv.at/Dokumente/Bundesnormen/NOR40262691/NOR40262691.html',
    });
    const ctx = createMockContext({
      errors: risDocumentResource.errors,
      uri: new URL('ris://document/BrKons/NOR40262691'),
    });
    const params = risDocumentResource.params!.parse({
      application: 'BrKons',
      documentNumber: 'NOR40262691',
    });
    const result = await risDocumentResource.handler(params, ctx);
    expect(result).toContain('World');
    expect(result).not.toContain('<b>');
    expect(fetchDocumentContent).toHaveBeenCalledWith(expect.stringContaining('.html'), ctx);
  });

  // The resource renders through the same renderDocument helper, so the markdown-boundary
  // strip of RIS's screen-reader twins has to reach this surface too — it is markdown-only,
  // and a duplicated citation here would corrupt injected context the same way.
  it('keeps merged headings and exponents in resource markdown', async () => {
    const text = readFileSync(
      new URL('../fixtures/ris/document-brkons-merged.html', import.meta.url),
      'utf8',
    );
    fetchDocumentContent.mockResolvedValue({ text, byteSize: text.length, url: 'https://x' });
    const body = await readDocument('BrKons', 'NOR40274359');
    expect(body).toContain('| in der Gehaltsstufe | A 1 | A 2 |');
    expect(body).toContain('10^5 Pa');
  });

  it('drops the screen-reader expansions and keeps the visible citation', async () => {
    const html = readFileSync(
      new URL('../fixtures/ris/document-brkons-sr-only.html', import.meta.url),
      'utf8',
    );
    fetchDocumentContent.mockResolvedValue({ text: html, byteSize: html.length, url: 'https://x' });
    const ctx = createMockContext({
      errors: risDocumentResource.errors,
      uri: new URL('ris://document/BrKons/NOR40262691'),
    });
    const params = risDocumentResource.params!.parse({
      application: 'BrKons',
      documentNumber: 'NOR40262691',
    });
    const result = await risDocumentResource.handler(params, ctx);

    expect(result).toContain('BGBl. I Nr. 165/1999 zuletzt geändert durch BGBl. I Nr. 70/2024');
    expect(result).not.toContain('Bundesgesetzblatt Teil eins');
    expect(result).toContain('§ 0');
    expect(result).not.toContain('Paragraph 0');
  });

  // Same converter as the tool: statutory labels without a generated ordinal in front (#52),
  // ordinals inside running text without a backslash (#60).
  it('renders statutory list labels and mid-sentence ordinals as the tool does', async () => {
    const read = async (name: string) => {
      const html = readFileSync(new URL(`../fixtures/ris/${name}`, import.meta.url), 'utf8');
      fetchDocumentContent.mockResolvedValue({
        text: html,
        byteSize: html.length,
        url: 'https://x',
      });
      const ctx = createMockContext({
        errors: risDocumentResource.errors,
        uri: new URL('ris://document/BrKons/NOR40262455'),
      });
      const params = risDocumentResource.params!.parse({
        application: 'BrKons',
        documentNumber: 'NOR40262455',
      });
      return (await risDocumentResource.handler(params, ctx)) as string;
    };

    const lists = await read('document-brkons-absatz-lists.html');
    expect(lists).toContain('\n(1) Für die Verarbeitung personenbezogener Daten');
    expect(lists).toContain('\n  6. Art. 16 (Recht auf Berichtigung)');
    expect(lists).toContain('\n    a) in Bezug auf personenbezogene Daten');
    expect(lists).toContain('besteht.  \n  In allen anderen Fällen');
    expect(lists).toContain('zu erheben.  \n(1a) Für die nicht von Abs. 1');
    expect(lists).not.toMatch(/^\s*\d+\. („?\(\d+[a-z]*\)|„?\d+[a-z]*\.|„?[a-z]{1,2}\))/mu);

    const ordinals = await read('document-bgblauth-ordinals.html');
    expect(ordinals).toContain('\n„(12) § 64 Abs. 5');
    expect(ordinals).toContain('tritt mit 1. Oktober 2026 in Kraft');
    expect(ordinals).not.toMatch(/\d\\\./u);
  });

  // The tool's PDF path backs this surface too (#97): a PDF-only document reads as its
  // extracted text, fenced, since PDF text is not Markdown.
  it('returns a PDF-only document’s extracted text, fenced, with the provenance note', async () => {
    const pdf = pdfFixture('document-begut-companion-text-layer.pdf');
    servePdf(pdf);
    const { text } = await pdfParser.extractText(new Uint8Array(pdf));
    const pages = text as string[];
    const expected = pages
      .map((page, i) => `--- Page ${i + 1} of ${pages.length} ---\n${page.trim()}`)
      .join('\n\n');

    const result = await readDocument('Mrp', 'MRP_20261021_67');

    const fences = new MarkdownIt('default', { html: true })
      .parse(result, {})
      .flatMap((token) => (token.type === 'fence' ? [token.content] : []));
    expect(fences).toEqual([`${expected}\n`]);
    expect(result).toContain('Text extracted from the PDF');
    expect(result).toContain(
      'https://ogd.ris.bka.gv.at/Dokumente/Mrp/MRP_20261021_67/MRP_20261021_67.pdf',
    );
    expect(fetchDocumentContent).not.toHaveBeenCalled();
  });

  it('falls back to the unavailable-format notice text when an authentic PDF has no text layer', async () => {
    servePdf(pdfFixture('document-no-text-layer.pdf'));
    const result = await readDocument('Bvb', 'BVB_BU_JE_20260703_9');
    expect(result).toContain('Bvb publishes only the signed authentic PDF');
    expect(result).toContain('none of its 2 pages carries a text layer');
    expect(fetchDocumentBytes).toHaveBeenCalledWith(
      'https://ogd.ris.bka.gv.at/Dokumente/Bvb/BVB_BU_JE_20260703_9/BVB_BU_JE_20260703_9.pdfsig',
      expect.anything(),
      expect.objectContaining({ maxBytes: 16 * 1024 * 1024 }),
    );
    expect(fetchDocumentContent).not.toHaveBeenCalled();
  });

  it('keeps the metadata-only note for BgblAlt, with no fetch at all', async () => {
    const result = await readDocument('BgblAlt', 'NOR12345');
    expect(result).toContain('metadata-only');
    expect(fetchDocumentBytes).not.toHaveBeenCalled();
    expect(fetchDocumentContent).not.toHaveBeenCalled();
  });

  // Same converter as the tool: RIS's root-relative image paths resolve against the
  // rendition's URL on the content host (#91).
  it('emits the same absolute image URLs as the tool', async () => {
    serveRendition(
      readFileSync(new URL('../fixtures/ris/document-avsv-images.html', import.meta.url), 'utf8'),
    );
    const result = await readDocument('Avsv', 'AVSV_2026_0062');

    expect(result).toContain(`![2\\*Converted](<${AVSV_FOLDER}/image001.jpg>)`);
    expect(result).toContain(`![2\\*Converted](<${AVSV_FOLDER}/image002.jpg>)`);
    expect(result).not.toContain('](/Dokumente');
    expect(result).toContain('Dachverband der Sozialversicherungsträger');
    expect(fetchDocumentBytes).not.toHaveBeenCalled();
  });

  it('keeps an image-only rendition’s image URLs, with the note, when its PDF has no text', async () => {
    serveRendition(
      '<div class="paperw100"><p><img src="/Dokumente/Avsv/AVSV_2026_0062/image001.jpg" alt="" /></p></div>',
    );
    servePdf(pdfFixture('document-no-text-layer.pdf'));
    const result = await readDocument('Avsv', 'AVSV_2026_0062');

    expect(result.startsWith(`![](<${AVSV_FOLDER}/image001.jpg>)\n\n`)).toBe(true);
    expect(result).toContain('carries only 1 page image and no extractable text');
    expect(result).toContain(`content_urls.pdf (${AVSV_FOLDER}/AVSV_2026_0062.pdf)`);
    expect(fetchDocumentBytes).toHaveBeenCalledWith(
      `${AVSV_FOLDER}/AVSV_2026_0062.pdf`,
      expect.anything(),
      expect.objectContaining({ maxBytes: 16 * 1024 * 1024 }),
    );
  });
});

describe('risDocumentResource — overflow degradation', () => {
  it('degrades an oversized document to a section outline plus a tool-retrieval notice', async () => {
    const html = oversizedArticlesHtml();
    fetchDocumentContent.mockResolvedValue({ text: html, byteSize: html.length, url: 'https://x' });
    const ctx = createMockContext({
      errors: risDocumentResource.errors,
      uri: new URL('ris://document/BrKons/NOR40262691'),
    });
    const params = risDocumentResource.params!.parse({
      application: 'BrKons',
      documentNumber: 'NOR40262691',
    });
    const result = await risDocumentResource.handler(params, ctx);

    expect(typeof result).toBe('string');
    // Lists section names and points the caller at the tool (the resource has no selector).
    expect(result).toContain('Artikel 1');
    expect(result).toContain('sections');
    expect(result).toContain('ris_get_document');
    // The full document body is not inlined — only the outline.
    expect(result).not.toContain('xSECTIONx1x');
  });

  // The resource shares outlineDocument() with the tool, so it follows the byte budget
  // wherever that lands — including the band that stopped overflowing once the
  // screen-reader strip halved every rendered byte count.
  it('degrades a document sized between the current budget and the pre-strip calibration', async () => {
    const body = (n: number) => `<p>${`xSECTIONx${n}x `.repeat(1000)}</p>`;
    const html = Array.from(
      { length: 6 },
      (_, i) => `<h2>Artikel ${i + 1}</h2>${body(i + 1)}`,
    ).join('\n');
    fetchDocumentContent.mockResolvedValue({ text: html, byteSize: html.length, url: 'https://x' });
    const ctx = createMockContext({
      errors: risDocumentResource.errors,
      uri: new URL('ris://document/BrKons/NOR40262691'),
    });
    const params = risDocumentResource.params!.parse({
      application: 'BrKons',
      documentNumber: 'NOR40262691',
    });
    const result = await risDocumentResource.handler(params, ctx);

    expect(result).toContain('6 sections');
    expect(result).toContain('ris_get_document');
    expect(result).not.toContain('xSECTIONx1x');
  });

  // The resource degrades through the same roster helper, so a heading-free decision — which
  // used to be inlined whole at any size — now lists the windows the tool can retrieve.
  it('degrades an oversized heading-free document to a window outline', async () => {
    const body = 'Der Beschwerdeführer brachte vor. '.repeat(8);
    const html = Array.from({ length: 400 }, (_, i) => `<p>xPARAx${i}x ${body}</p>`).join('\n');
    fetchDocumentContent.mockResolvedValue({ text: html, byteSize: html.length, url: 'https://x' });
    const ctx = createMockContext({
      errors: risDocumentResource.errors,
      uri: new URL('ris://document/Bvwg/JJT_20260101_BVWG_001'),
    });
    const params = risDocumentResource.params!.parse({
      application: 'Bvwg',
      documentNumber: 'JJT_20260101_BVWG_001',
    });
    const result = await risDocumentResource.handler(params, ctx);

    expect(result).toContain('Part 1 of ');
    expect(result).toContain('contiguous windows');
    expect(result).toContain('ris_get_document');
    // The roster is windows, and the heading says so — this surface carries only names and
    // byte sizes, so calling them sections is the only thing that could correct the reader.
    expect(result).toMatch(/\*\*\d+ windows\*\*/u);
    expect(result).not.toContain('sections** (retrieve');
    // The body is not inlined — only the roster and the notice.
    expect(result).not.toContain('xPARAx0x');
  });

  // The resource lists the roster the tool resolves, so a translation's German and English
  // headings for one provision are one entry here too (#112).
  it('outlines a translation one entry per provision, as the tool does', async () => {
    serveRendition(
      readFileSync(new URL('../fixtures/ris/document-erv-1962-235.html', import.meta.url), 'utf8'),
    );
    const result = await readDocument('Erv', 'ERV_1962_235');

    expect(result).toContain('**28 sections** (retrieve by name):');
    expect(result).toContain('- `§ 1` — 4533 bytes');
    expect(result).not.toMatch(/ \(\d+\)` —/u);
  });

  // Oversized Erläuterungen carry no §/Artikel/Anlage section, so the resource lists the roster
  // the tool resolves: their own headings, in document order (#117).
  it('outlines oversized Erläuterungen by their own headings, in document order', async () => {
    serveRendition(
      readFileSync(
        new URL('../fixtures/ris/document-begut-f2f0af89-erl.html', import.meta.url),
        'utf8',
      ),
    );
    const result = await readDocument('Begut', 'BEGUT_F2F0AF89_6E87_449F_A706_0D66F9C28E4A');

    const [header, first, second] = result.split('\n');
    expect(header).toBe('**29 sections** (retrieve by name):');
    expect(first).toBe('- `Erläuterungen I. Allgemeiner Teil Allgemeines` — 4851 bytes');
    expect(second).toBe('- `Verhältnis zu Rechtsvorschriften der Europäischen Union:` — 502 bytes');
    expect(result).toContain('- `Zu Z 10 (§ 14 Abs. 3 EU-JZG)` — 1280 bytes');
    expect(result).toContain(
      'It is not divided into §/Artikel/Anlage sections, so it is listed as 29 entries for its own headings, in document order;',
    );
    expect(result).toContain('ris_get_document');
    expect(result).not.toContain('Part 1 of 3');
  });

  // Oversized §/Artikel/Anlage sections expand on the resource surface identically to the tool,
  // disclosing split headings and Part n of N cuts in its notice (#121).
  it('splits an oversized section by its own headings and parts, disclosing the split in the notice', async () => {
    serveRendition(
      readFileSync(
        new URL('../fixtures/ris/document-bgblauth-2012-i-51.html', import.meta.url),
        'utf8',
      ),
    );
    const result = await readDocument('BgblAuth', 'BGBLA_2012_I_51');

    const lines = result.split('\n');
    expect(lines[0]).toBe('**15 sections** (retrieve by name):');
    expect(lines[1]).toMatch(/^- `Artikel 1 — Vorspann` — \d+ bytes$/u);
    expect(lines[2]).toMatch(
      /^- `Artikel 1 — Änderung des Bundes-Verfassungsgesetzes` — \d+ bytes$/u,
    );
    expect(lines[3]).toMatch(/^- `Artikel 1 — „B\. Ordentliche Gerichtsbarkeit“` — \d+ bytes$/u);
    expect(lines[4]).toMatch(
      /^- `Artikel 1 — „B\. Verfassungsgerichtsbarkeit“ \(Part 1 of 2\)` — \d+ bytes$/u,
    );
    expect(lines[5]).toMatch(
      /^- `Artikel 1 — „B\. Verfassungsgerichtsbarkeit“ \(Part 2 of 2\)` — \d+ bytes$/u,
    );
    expect(lines[6]).toBe('- `Artikel 9` — 6133 bytes');
    expect(result).toContain('split by their own headings');
    expect(result).toContain('(Part n of N)');
    expect(result).toContain('ris_get_document');
  });

  it('discloses direct Part n of N cuts on a resource outline with no unquoted inner headings', async () => {
    const lines = 'Der Beschwerdeführer brachte vor.\n'.repeat(1_500);
    serveRendition(`<h2>Artikel 1</h2><p>Kurz</p><h2>Artikel 2</h2><p>${lines}</p>`);
    const result = await readDocument('BgblAuth', 'BGBLA_2025_I_100');

    expect(result).toContain('- `Artikel 2 (Part 1 of 2)` — ');
    expect(result).toContain('- `Artikel 2 (Part 2 of 2)` — ');
    expect(result).toContain('cut at line breaks into "<section> (Part n of N)"');
    expect(result).not.toContain('split by their own headings');
  });

  it('keeps an unsplit section outline notice unchanged on the resource surface', async () => {
    const body = (n: number) => `<p>${`xSECTIONx${n}x `.repeat(1000)}</p>`;
    const html = Array.from(
      { length: 6 },
      (_, i) => `<h2>Artikel ${i + 1}</h2>${body(i + 1)}`,
    ).join('\n');
    serveRendition(html);
    const result = await readDocument('BrKons', 'NOR40262691');

    expect(result).toContain('**6 sections** (retrieve by name):');
    expect(result).not.toContain('split by their own headings');
    expect(result).not.toContain('(Part n of N)');
  });

  it('returns markdown text in full for a document under the budget', async () => {
    fetchDocumentContent.mockResolvedValue({
      text: '<p>Kurzer <b>Text</b></p>',
      byteSize: 24,
      url: 'https://x',
    });
    const ctx = createMockContext({
      errors: risDocumentResource.errors,
      uri: new URL('ris://document/BrKons/NOR40262691'),
    });
    const params = risDocumentResource.params!.parse({
      application: 'BrKons',
      documentNumber: 'NOR40262691',
    });
    const result = await risDocumentResource.handler(params, ctx);
    expect(result).toContain('Text');
    expect(result).not.toContain('sections');
  });
});

describe('risDocumentResource — error mapping', () => {
  // The handler's `.catch()` re-maps errors surfaced while resolving/fetching the document
  // onto this resource's declared contract: NotFound becomes document_not_found and
  // ServiceUnavailable becomes upstream_error.
  it('maps a fetchDocumentContent NotFound rejection to the document_not_found contract error', async () => {
    fetchDocumentContent.mockRejectedValue(notFound('RIS content host returned 404.', {}));
    const ctx = createMockContext({
      errors: risDocumentResource.errors,
      uri: new URL('ris://document/BrKons/NOR40262691'),
    });
    const params = risDocumentResource.params!.parse({
      application: 'BrKons',
      documentNumber: 'NOR40262691',
    });
    const err = await captureError(risDocumentResource.handler(params, ctx));
    expect(err.code).toBe(JsonRpcErrorCode.NotFound);
    expect(err.data).toMatchObject({ reason: 'document_not_found' });
  });

  it('maps a PDF-only document’s PDF 404 to the document_not_found contract error', async () => {
    fetchDocumentBytes.mockRejectedValue(notFound('RIS content host returned 404.', {}));
    const err = await readError('ris://document/Mrp/MRP_20991231_1');
    expect(err.code).toBe(JsonRpcErrorCode.NotFound);
    expect(err.data).toMatchObject({ reason: 'document_not_found' });
  });

  it('maps a fetchDocumentContent ServiceUnavailable rejection to the upstream_error contract error', async () => {
    fetchDocumentContent.mockRejectedValue(
      serviceUnavailable('RIS returned HTTP 500 with no error envelope.', { status: 500 }),
    );
    const ctx = createMockContext({
      errors: risDocumentResource.errors,
      uri: new URL('ris://document/BrKons/NOR40262691'),
    });
    const params = risDocumentResource.params!.parse({
      application: 'BrKons',
      documentNumber: 'NOR40262691',
    });
    const err = await captureError(risDocumentResource.handler(params, ctx));
    expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(err.data).toMatchObject({ reason: 'upstream_error', retryable: true });
  });

  it.each([
    [JsonRpcErrorCode.Forbidden, 'access_denied', false, undefined, /refused access/iu],
    [JsonRpcErrorCode.RateLimited, 'rate_limited', true, undefined, /fewer concurrent requests/u],
    [JsonRpcErrorCode.RateLimited, 'rate_limited', true, '120', /fewer concurrent requests/u],
  ] as const)(
    'maps a refusal (%i) through resources/read',
    async (code, reason, retryable, retryAfter, hint) => {
      fetchDocumentContent.mockRejectedValue(new McpError(code, 'HTTP failure', { retryAfter }));
      const err = await readError('ris://document/BrKons/NOR40262691');
      expect(err).toMatchObject({
        code,
        data: { reason, retryable, recovery: { hint: expect.stringMatching(hint) } },
      });
      expect(err.data?.retryAfter).toBe(retryAfter);
    },
  );

  it('maps a redirect RIS repeats on every fetch to upstream_error, not retryable', async () => {
    fetchDocumentContent.mockRejectedValue(
      serviceUnavailable('RIS at https://ogd.ris.bka.gv.at answered with a redirect loop.', {
        reason: 'too_many_redirects',
        retryable: false,
      }),
    );
    const err = await readError('ris://document/BrKons/NOR40262691');
    expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(err.data).toMatchObject({ reason: 'upstream_error', retryable: false });
    expect(err.data?.recovery).toMatchObject({
      hint: expect.stringMatching(/^Retrying will not help/u),
    });
  });

  it('maps a content-fetch deadline to upstream_timeout with the cold-render recovery', async () => {
    // Since 0.10.17 a fetch deadline is Timeout, not ServiceUnavailable — undeclared here, it
    // reached the wire as a bare -32004. It gets its own reason rather than a widened
    // upstream_error guard, since ctx.fail resolves the code from the contract entry.
    fetchDocumentContent.mockRejectedValue(
      timeout('fetch GET https://www.ris.bka.gv.at/Dokumente timed out.', {}),
    );
    const err = await readError('ris://document/BrKons/NOR40262691');
    expect(err.code).toBe(JsonRpcErrorCode.Timeout);
    expect(err.data).toMatchObject({ reason: 'upstream_timeout', retryable: true });
    expect(err.data?.recovery).toMatchObject({
      hint: expect.stringContaining('renders a document on first request'),
    });
  });

  it('maps a bot-check page to content_host_blocked with the operator recovery (#75)', async () => {
    fetchDocumentContent.mockRejectedValue(
      configurationError(
        'RIS content host https://www.ris.bka.gv.at answered with a bot-check page instead of the document.',
        { reason: 'content_host_blocked', retryable: false },
      ),
    );
    const err = await readError('ris://document/BrKons/NOR40264172');
    expect(err.code).toBe(JsonRpcErrorCode.ConfigurationError);
    expect(err.data).toMatchObject({ reason: 'content_host_blocked', retryable: false });
    const hint = (err.data?.recovery as { hint?: string } | undefined)?.hint ?? '';
    expect(hint).toContain('RIS_CONTENT_BASE_URL');
    expect(hint).toContain('https://ogd.ris.bka.gv.at');
    expect(hint).toContain('server operator');
  });
});

// The fold is tabled in tests/tools/_shared.test.ts; this pins that the resource reads with it.
describe('risDocumentResource — an application code in another letter case (#107)', () => {
  it('reads ris://document/brkons/… as BrKons', async () => {
    serveRendition('<p>Hello</p>');
    expect(await readDocument('brkons', 'NOR40262691')).toContain('Hello');
    expect(buildDocumentContentUrl).toHaveBeenCalledWith('BrKons', 'NOR40262691', 'html');
  });
});

/**
 * A URI carries a non-ASCII letter percent-encoded — the SDK encodes a raw `ö` the same way
 * before matching — so the entry point decodes template variables before `params` validation.
 * Read through the real server over stdio, with the content host pointed at a loopback stub:
 * the document number must reach the content URL encoded exactly once.
 */
describe('risDocumentResource — a document number with a non-ASCII letter (decodeResourceParams)', () => {
  /** A PruefGewO document number RIS serves (verified live 2026-11-09). */
  const DOCUMENT_NUMBER =
    'PRUEF_20250710_2025_0_362_077_BMWET_Höhere_Berufliche_Bildung_HBB_Gesetz_';

  it('reads it from its percent-encoded URI through the server entry point', async () => {
    const requested: string[] = [];
    const host = createServer((request, response) => {
      requested.push(request.url ?? '');
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end('<html><body><p>Höhere Berufliche Bildung</p></body></html>');
    });
    host.listen(0, '127.0.0.1');
    await once(host, 'listening');
    const { port } = host.address() as AddressInfo;
    const child = spawn(
      'bun',
      ['run', fileURLToPath(new URL('../../src/index.ts', import.meta.url))],
      {
        env: {
          ...process.env,
          MCP_TRANSPORT_TYPE: 'stdio',
          MCP_AUTH_MODE: 'none',
          MCP_LOG_LEVEL: 'emerg',
          OTEL_ENABLED: 'false',
          RIS_CONTENT_BASE_URL: `http://127.0.0.1:${port}`,
        },
        stdio: ['pipe', 'pipe', 'inherit'],
      },
    );
    const exited = once(child, 'exit');
    const lines = createInterface({ input: child.stdout });
    const replies = lines[Symbol.asyncIterator]();
    const send = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`);
    const encoded = encodeURIComponent(DOCUMENT_NUMBER);
    try {
      send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'ris-resource-test', version: '1.0.0' },
        },
      });
      await replies.next();
      send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      send({
        jsonrpc: '2.0',
        id: 2,
        method: 'resources/read',
        params: { uri: `ris://document/PruefGewO/${encoded}` },
      });
      expect(JSON.parse((await replies.next()).value!)).toMatchObject({
        id: 2,
        result: {
          contents: [
            expect.objectContaining({ text: expect.stringContaining('Höhere Berufliche') }),
          ],
        },
      });
      expect(requested).toEqual([`/Dokumente/PruefGewO/${encoded}/${encoded}.html`]);
    } finally {
      lines.close();
      child.kill('SIGTERM');
      await exited;
      host.close();
    }
  }, 15_000);
});
