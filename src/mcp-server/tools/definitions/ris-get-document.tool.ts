/**
 * @fileoverview ris_get_document — read one RIS document's full text (markdown/html/xml)
 * or its rendition URLs, with explicit binding status and the amtssigniert Authentisch PDF
 * surfaced wherever it exists. Two addressing modes route to the same fetch path:
 * `document_number` with an explicit or inferred `application`, or a `document_url` — a record's own ELI or `Dokument.wxe`
 * web view, read for the pair it names without fetching it (see `readDocumentLink`), or a
 * `/Dokumente/` URL from a result's content_urls, which also carries the one route to a draft's
 * companion documents, whose per-record opaque filenames no document number reaches (see
 * {@link COMPANION_STEMS} for the shapes RIS files them under).
 * Format availability varies by application (full text · authentic-PDF-only · PDF-only ·
 * metadata-only). Where a PDF is a document's only rendition — the PDF-only and
 * authentic-PDF-only applications, and a companion filed with no html twin — `markdown` returns
 * the PDF's extracted text instead (see {@link readPdfText}), marked `text_source: pdf` and
 * fenced in `content[]`; `html` and `xml` there, every format on a metadata-only application,
 * and a PDF whose text cannot be extracted degrade to a `format_unavailable` notice on a
 * success result, never an error. An html rendition that converts to page images alone reads
 * its PDF's text the same way, keeping the images with a notice when the PDF has none.
 * Markdown conversion drops the `.sr-only` screen-reader twin RIS ships beside every
 * abbreviated citation, keeping the visible form; renders each Absatz, Ziffer, and litera under its own statutory label, with no
 * generated list ordinal; escapes a `N. ` ordinal only where it would open a list item; and
 * resolves each root-relative image source against the rendition's URL.
 * `html` and `xml` pass through untouched. Oversized markdown overflows to a
 * retrievable outline rather than a silent truncation — its §/Artikel/Anlage sections (any
 * section over the 40,000-byte budget split by its own unquoted inner headings into
 * `<section> — <heading>` sub-entries or by line-bounded byte windows into
 * `<section> (Part n of N)` parts); its own headings where it is not divided into such sections;
 * `Part n of N` byte windows where it has fewer than two headings at all (see
 * {@link addressableSections}); a follow-up call with `sections:[…]` returns just the chosen
 * entries, and a selector matching nothing gets the outline back with a notice rather than the
 * whole document. Raw `html` and `xml` are never
 * sliced: over the same budget they come back as a `kind: link` result that carries no text
 * and points at `content_urls`, which fetches the whole artifact in one GET. Raw text that
 * does return is fenced in `content[]`, so markup never renders there as markdown. The shared
 * {@link renderDocument} helper backs both this tool and the `ris://document/…` resource.
 * @module mcp-server/tools/definitions/ris-get-document
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { tool, z } from '@cyanheads/mcp-ts-core';
import {
  JsonRpcErrorCode,
  McpError,
  requestCancelled,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import {
  escapeMarkdownInline,
  markdown,
  markdownImage,
  markdownLink,
  OUTLINE_VARIANT,
  type OutlineResult,
  outlineOnOverflow,
  pdfParser,
  type SectionMeta,
} from '@cyanheads/mcp-ts-core/utils';
import { NodeHtmlMarkdown, type TranslatorConfigFactory } from 'node-html-markdown';

import { getServerConfig } from '@/config/server-config.js';
import { dropClosingMarks } from '@/services/ris/closing-marks.js';
import { inferDocumentApplication, readDocumentLink } from '@/services/ris/document-link.js';
import type { RisApplication, RisBindingStatus } from '@/services/ris/reference/index.js';
import { RIS_APPLICATIONS } from '@/services/ris/reference/index.js';
import {
  fetchableOrigins,
  getRisService,
  RIS_CONTENT_FORMATS,
  type RisContentFormat,
} from '@/services/ris/ris-service.js';
import type { RisDocumentContent } from '@/services/ris/types.js';

import { installMergedTables } from './_merged-tables.js';
import {
  escapedNoticeTrailer,
  failAccessError,
  foldCodeCase,
  isUnretryableUpstream,
  joinNotices,
  renditionLinks,
  throttleAdvice,
  unretryableUpstreamData,
} from './_shared.js';

/** The seven canonical binding labels (Design Decisions › Binding status). */
const BINDING_STATUSES = [
  'authentic',
  'consolidated_informational',
  'historical_record',
  'decision',
  'preparatory',
  'administrative_directive',
  'translation',
] as const satisfies readonly RisBindingStatus[];

/**
 * Requested output format. `markdown` and `html` both read the HTML rendition, and `markdown`
 * reads the PDF's text where a document has no HTML rendition.
 */
export type DocumentFormat = 'markdown' | 'html' | 'xml' | 'urls_only';

/** The rendition markdown text came from — the `text_source` output values. */
const TEXT_SOURCES = ['html', 'pdf'] as const;
type TextSource = (typeof TEXT_SOURCES)[number];

/**
 * Serialized-length budget for inlining document text, and the size of one addressable
 * window. Above it, markdown overflows to an outline instead of returning whole — the roster
 * {@link addressableSections} resolves: its §/Artikel/Anlage sections, else its own headings,
 * else the byte windows {@link windowDocument} cuts, so a rendition with nothing to split it on
 * is retrievable rather than returned whole at any size (gazette and announcement bodies and
 * consolidated `§ 0` promulgation records carry no headings at all, measured live to 399,972
 * bytes on a Bvwg decision before its headings were read).
 *
 * Sized against what one tool result can carry into a working context (≈10K tokens of legal
 * prose), not against what counts as a pathological document: across live samples the
 * documents callers routinely read land well under it — consolidated-law sections at 2–3 KB,
 * drafts and bills at 6–36 KB — while the multi-act bills and long translations that motivated
 * the outline (71 KB–199 KB) route through it. One number serves both roles because a window
 * is by definition one result's worth, which is what the budget already means.
 *
 * Handed to `outlineOnOverflow`, which measures `JSON.stringify` length (≈ UTF-8 bytes for
 * the mostly-Latin legal text); the exact `byte_size` is reported separately.
 *
 * The same number bounds raw `html` and `xml`, measured on `byte_size` — the figure the caller
 * sees and the link notice cites. Those are never windowed (their bodies are typically one
 * line, and a slice is not well-formed), so over the budget they return a `kind: link` result
 * instead. Every HTML rendition opens with a 40–70 KB stylesheet header, so html practically
 * never inlines; markdown is the reading format, and `content_urls.html` the authentic markup.
 */
export const OUTLINE_BUDGET_BYTES = 40_000;

const APPLICATION_CODES = RIS_APPLICATIONS.map((app) => app.code) as [string, ...string[]];

const APPLICATION_BY_CODE = new Map<string, RisApplication>(
  RIS_APPLICATIONS.map((app) => [app.code, app]),
);

/** Content-path segment → application, for reverse-mapping a passed document_url. */
const APPLICATION_BY_SEGMENT = new Map<string, RisApplication>(
  RIS_APPLICATIONS.flatMap((app) =>
    app.contentPathSegment !== null ? [[app.contentPathSegment, app] as const] : [],
  ),
);

/**
 * Lowercase file extensions a rendition URL may end in — the constructible
 * `RisContentFormat` set plus the derived `.pdfsig` authentic variant (see
 * {@link authenticPdfFrom}). A `document_url`'s trailing filename must carry one of these;
 * an unknown extension addresses something this tool cannot render.
 */
const RENDITION_EXTENSIONS = new Set<string>([...RIS_CONTENT_FORMATS, 'pdfsig']);

/**
 * Filename stems of a companion document — the `Erläuterungen`, `Textgegenüberstellung`,
 * `Vorblatt und WFA`, cover letter, and annex texts a `Begut` draft or `RegV` bill ships
 * beside its main text, surfaced on a `ris_search_drafts` record's `materials`. The stem is
 * opaque and per-record — the URL is the only handle, so nothing about a companion is
 * reconstructible from a document number, and this list is what decides whether a passed
 * `document_url` may address a file other than the main rendition. Three shapes, every one
 * of the 23,483 companion URLs across the full live Begut + RegV corpus (7,185 records,
 * every page of both applications, drafts from 2003 through 2026):
 *
 * - `{Materialien|Schreiben|Anlagen}_{NNNN}_{UUID}` — 4,763, all on records from 2026.
 * - `COO_{n}_{n}_{n}_{n}` — 18,719, the Fabasoft object address, on every record before
 *   2026. Not a date: the leading group is a constant store id, so nothing here is a year.
 *   Refusing it refused four companion URLs in five (#35).
 * - `{NNNN}_{UUID}` — 1, the ordinal + UUID tail with no prefix, on one RegV record.
 *
 * Each alternative is anchored end to end over hex digits, `_`, and its own literal prefix,
 * so an accepted stem can carry no `/`, `.`, `%`, backslash, or null byte. Widening happens
 * by adding a whole alternative, never by relaxing one into a prefix or substring test — RIS
 * names the per-record inline formula images `Material-COO_…` and `Anlage-COO_…`, ~55 on
 * every draft record, and a passed filename matching none of these shapes is content this
 * tool would otherwise fetch blind inside the document's folder.
 */
const COMPANION_STEMS: readonly RegExp[] = [
  /^(?:Materialien|Schreiben|Anlagen)_\d{4}_[0-9A-F]{8}(?:_[0-9A-F]{4}){3}_[0-9A-F]{12}$/iu,
  /^COO(?:_\d{1,10}){4}$/u,
  /^\d{4}_[0-9A-F]{8}(?:_[0-9A-F]{4}){3}_[0-9A-F]{12}$/iu,
];

/** Whether a `document_url`'s filename stem addresses a companion document. */
function isCompanionStem(stem: string): boolean {
  return COMPANION_STEMS.some((pattern) => pattern.test(stem));
}

/**
 * Drop RIS's screen-reader twin, space out an Absatz label, pass every other span through
 * untouched. RIS renditions carry each abbreviated legal reference twice — the visible
 * citation in `<span aria-hidden="true">` and its spelled-out expansion in
 * `<span class="sr-only">` — which a plain translation concatenates with no separator
 * (`§ 0Paragraph 0`) and which inflates every byte figure derived from the rendered text. The
 * visible form is the twin that survives: it is the canonical citation a caller copies back
 * into `norm`, `title`, or `ris_lookup_citation`. The Absatz label (`span.Absatzzahl`) sits
 * flush against its text in the markup (`(1)Für`), so it gets the one space RIS's stylesheet
 * supplies.
 */
const translateSpan: TranslatorConfigFactory = ({ node }) => {
  if (node.classList.contains('sr-only')) return { ignore: true };
  const lowered = node.classList.contains('Tief');
  if (lowered || node.classList.contains('Hoch') || node.classList.contains('FNZeichen')) {
    return {
      postprocess: ({ content }) => {
        const run = content.trim();
        if (!run) return content;
        const marker = lowered ? '\\_' : '^';
        const marked = !lowered && run === '.' ? '·' : `${marker}\uD801${run}\uD802`;
        return content.replace(run, () => marked);
      },
    };
  }
  return node.classList.contains('Absatzzahl') ? { postfix: ' ' } : {};
};

/**
 * Defer bracing until the next visible character is known (it may be in a sibling
 * element). The delimiters follow the same lone-surrogate invariant as ORDINAL_ESCAPE_MARK.
 */
function resolveScripts(text: string): string {
  if (!text.includes('\uD801')) return text;
  return text.replace(
    /\uD801([^\uD801\uD802]*)\uD802(?=([\p{L}\p{N}])?)|[\uD801\uD802]/gu,
    (_match, run: string | undefined, next: string | undefined) => {
      if (run === undefined) return '';
      return next || /\s/u.test(run) ? `{${run}}` : run;
    },
  );
}

/**
 * The statutory label RIS prints on a list item: `span.Absatzzahl` on an Absatz (`(1a)`,
 * `„(12)`), `div.SymE1`–`SymE7` on a Ziffer, litera, and each level below (`2.`, `b)`, `aa)`)
 * — the seven levels RIS's stylesheet defines. Absätze render as
 * `<ol class="wai-absatz-list">` and Ziffern/litterae as nested `<ol class="wai-list">`, but
 * the label element is what decides — a list item without one keeps the converter's marker.
 */
const STATUTORY_LABEL =
  'span.Absatzzahl, div.SymE1, div.SymE2, div.SymE3, div.SymE4, div.SymE5, div.SymE6, div.SymE7';

/** A markdown hard line break: two spaces before the newline. */
const HARD_BREAK = '  ';

/**
 * Lay out one statutory-labelled list item from its rendered content: blank lines dropped, a
 * label on its own line (a block `div.SymE*`) joined to the text after it by one space, the
 * item's own continuation lines — a further sentence, an `(Anm.: …)` note, a Schlussteil after
 * a nested list — set at `indent`, and every line but the last ending in one hard break (two
 * spaces), as the converter's own list items do: without the generated list around them, that
 * break is what keeps a renderer from joining two lines into one paragraph. Lines indented to
 * `childIndent` or deeper are a nested item's, already laid out at its own level, and pass
 * through. The first line carries no indentation: the item's prefix supplies it.
 */
export function layoutLabelledItem(
  content: string,
  indent: string,
  childIndent: string,
  labelOnOwnLine: boolean,
): string {
  const lines: string[] = [];
  let joinNext = labelOnOwnLine;
  for (const raw of content.split('\n')) {
    const line = raw.trimEnd();
    const text = line.trimStart();
    if (text === '') continue;
    if (lines.length === 0) {
      lines.push(text);
      continue;
    }
    const nested = line.length - text.length >= childIndent.length;
    if (joinNext && !nested) lines[0] = `${lines[0]} ${text}`;
    else lines.push(nested ? line : indent + text);
    joinNext = false;
  }
  return lines.join(`${HARD_BREAK}\n`);
}

/**
 * Wrap the converter's `li` translator: an item carrying its own statutory label (see
 * {@link STATUTORY_LABEL}) renders as indentation (two spaces per nesting level), the label as
 * RIS prints it, one space, and the text — no generated ordinal, which would number an
 * inserted `(1a)` as `2.` and every one-item amendment list as `1.`. The label must belong to
 * the item itself, not to an item of a list nested inside it. An item with a sibling after it
 * ends in a hard break, which keeps the next item's line apart from its own.
 */
function labelledListItem(defaultItem: TranslatorConfigFactory): TranslatorConfigFactory {
  return (ctx) => {
    const label = ctx.node.querySelector(STATUTORY_LABEL);
    if (label === null || label.closest('li') !== ctx.node) return defaultItem(ctx);
    const indent = ctx.options.indent.repeat(ctx.indentLevel ?? 0);
    const separator = ctx.node.nextElementSibling === null ? '' : HARD_BREAK;
    return {
      surroundingNewlines: 1,
      prefix: indent,
      postprocess: ({ content }) =>
        layoutLabelledItem(content, indent, indent + ctx.options.indent, label.tagName === 'DIV') +
        separator,
    };
  };
}

/**
 * Stand-in for the backslash the converter puts before a `N. ` ordinal. A lone UTF-16 high
 * surrogate: decoded text never holds one (a decoder emits U+FFFD in its place, and the
 * parser's entity decoder does the same for `&#xD800;`), and {@link toMarkdown} replaces any
 * in its input the same way. Text does hold U+D800 as the high half of a U+10000–U+103FF pair
 * (Linear B, Old Italic, Gothic), so both patterns below run in unicode mode, where the mark
 * matches only as a lone surrogate — every such match is one the converter inserted.
 */
const ORDINAL_ESCAPE_MARK = '\uD800';

/**
 * An {@link ORDINAL_ESCAPE_MARK} after the digits of a `N. ` that opens a line: after
 * indentation and any blockquote (`>`) or list markers (`*`, `+`, `-`, `N.`, `N)`), where
 * CommonMark still reads it as a list item. Only `\n` opens a line and indentation is spaces
 * and tabs, so a run of `\r` or U+2028 cannot make the scan quadratic; the marker run is
 * bounded because JavaScriptCore drops an unbounded one to its slow regex interpreter.
 */
const LINE_START_ORDINAL_MARK = new RegExp(
  String.raw`(^|\n)([ \t]*(?:>[ \t]*|[*+-][ \t]+|\d{1,9}[.)][ \t]+){0,8}\d+)${ORDINAL_ESCAPE_MARK}`,
  'gu',
);

/** Every {@link ORDINAL_ESCAPE_MARK} the converter inserted. */
const ANY_ORDINAL_MARK = new RegExp(ORDINAL_ESCAPE_MARK, 'gu');

/**
 * HTML→markdown converter for one rendition of the `markdown` format. Markdown only — `html`
 * and `xml` return the authentic rendition byte-for-byte and never route through here. Read it
 * through {@link toMarkdown}, which settles the ordinal escapes.
 *
 * node-html-markdown keeps a separate translator collection per nesting context, and a
 * constructor-supplied custom translator only reaches the top-level one. RIS renders its
 * Inhaltsverzeichnis and Anmerkungen as tables, whose cells carry screen-reader twins of
 * their own, so the span translator has to be registered on every collection to reach them.
 * Only the top-level collection translates `li` at all, so the label layout goes there.
 *
 * The library's `lineStartEscape` escapes `N. ` anywhere in a text node — its ordinal
 * alternative is unanchored — and a text node often opens mid-line, so a date or enumeration
 * in running text would come out as `1\. Oktober`. The option keeps the library's other
 * alternatives verbatim; the ordinal escape moves to `textReplace`, which runs right after it
 * on the same escaped text and writes {@link ORDINAL_ESCAPE_MARK} where the backslash went.
 *
 * RIS writes image sources root-relative (`/Dokumente/…`), which resolve only against the host
 * the rendition came from, so each one is resolved against `renditionUrl` and written with
 * `markdownImage` — on every collection that translates images (top level, table cells, link
 * text; code blocks drop them). Each image reference written is pushed to `images`. The library
 * takes no base URL, so the converter is built per rendition.
 */
function markdownConverter(renditionUrl: string, images: string[]): NodeHtmlMarkdown {
  // Options are built fresh for every converter: the constructor appends a pattern to
  // `textReplace` in place, so a shared array would gain one per call.
  const converter = new NodeHtmlMarkdown({
    lineStartEscape: [/^(\s*?)((?:\+\s)|(?:[=>-])|(?:#{1,6}\s))/gm, '$1\\$2'],
    textReplace: [[/(\d)(\.\s)/g, `$1${ORDINAL_ESCAPE_MARK}$2`]],
  });
  // As the library's own translator: no source or a `data:` source drops the image.
  const translateImage: TranslatorConfigFactory = ({ node }) => {
    const src = node.getAttribute('src') ?? '';
    if (src === '' || /^data:/iu.test(src)) return { ignore: true };
    const image = markdownImage(
      node.getAttribute('alt') ?? '',
      URL.parse(src, renditionUrl)?.href ?? src,
      node.getAttribute('title'),
    );
    images.push(image);
    return { content: image, recurse: false };
  };
  for (const collection of [
    converter.translators,
    converter.aTagTranslators,
    converter.codeBlockTranslators,
    converter.tableTranslators,
    converter.tableRowTranslators,
    converter.tableCellTranslators,
  ]) {
    collection.set('span', translateSpan);
  }
  for (const collection of [
    converter.translators,
    converter.aTagTranslators,
    converter.tableCellTranslators,
  ]) {
    collection.set('img', translateImage);
  }
  converter.translators.set(
    'li',
    labelledListItem(converter.translators.get('li') as TranslatorConfigFactory),
  );
  return converter;
}

/**
 * Settle the ordinal escapes the converter marked: a `N. ` that opens an output line (after
 * indentation, blockquote, and list markers) keeps its backslash, since there it would read as
 * a list item; anywhere else the mark is dropped. Touches only a lone
 * {@link ORDINAL_ESCAPE_MARK}, so a backslash or character the source text carried is never
 * removed or added.
 */
export function resolveOrdinalEscapes(markdown: string): string {
  return markdown.replace(LINE_START_ORDINAL_MARK, '$1$2\\').replace(ANY_ORDINAL_MARK, '');
}

/** An RIS HTML rendition converted to markdown — see {@link toMarkdown}. */
export interface RenditionMarkdown {
  /** The markdown the `markdown` format returns. */
  readonly markdown: string;
  /**
   * Set only when the rendition is image-only — at least one image reference and otherwise
   * only whitespace, as RIS publishes a companion filed as one picture per PDF page: how many
   * images it holds.
   */
  readonly pageImages?: number;
}

/** Strip every whitespace character, leaving what a reader sees as content. */
function withoutWhitespace(text: string): string {
  return text.replace(/\s+/gu, '');
}

/**
 * Convert an RIS HTML rendition to the markdown the `markdown` format returns, every image
 * source resolved against `renditionUrl` — the URL the rendition was fetched from.
 */
export function toMarkdown(html: string, renditionUrl: string): RenditionMarkdown {
  const images: string[] = [];
  const converter = markdownConverter(renditionUrl, images);
  if (/(?:row|col)span/i.test(html)) installMergedTables(converter, html.length);
  const converted = resolveOrdinalEscapes(resolveScripts(converter.translate(html.toWellFormed())));
  // Image references in document order with only whitespace between them: what is left once
  // whitespace is stripped from both sides is the same string.
  const imageOnly =
    images.length > 0 && withoutWhitespace(converted) === withoutWhitespace(images.join(''));
  return imageOnly ? { markdown: converted, pageImages: images.length } : { markdown: converted };
}

/** Map an empty string from a form-based client to `undefined`. */
function meaningful(value: string | undefined): string | undefined {
  return value !== undefined && value !== '' ? value : undefined;
}

/** Constructed rendition URLs for a document, keyed by DataType. */
interface RenditionContentUrls {
  html?: string;
  pdf?: string;
  rtf?: string;
  xml?: string;
}

/**
 * A resolved document rendition — the shared unit behind the tool and the resource. A
 * companion document resolves to the same shape, addressed by `contentName` inside the
 * parent document's folder.
 */
export interface DocumentRendition {
  /** Application code the document belongs to (echoed). */
  readonly application: string;
  /** The amtssigniert authentic PDF (.pdfsig), where the application publishes one. */
  readonly authenticPdfUrl?: string;
  /** Legal binding status of the application's documents. */
  readonly bindingStatus: RisBindingStatus;
  /** Full byte size (UTF-8) of the text; present when text was fetched. */
  readonly byteSize?: number;
  /** Constructed rendition URLs (empty for authentic-PDF-only and metadata-only apps). */
  readonly contentUrls: RenditionContentUrls;
  /** Technical document number (echoed). */
  readonly documentNumber: string;
  /** The format served (echoes the request). */
  readonly format: DocumentFormat;
  /**
   * The notice every result built from the markdown text carries, saying what that text is:
   * where it was extracted from a PDF, the notice naming that PDF and what extraction loses;
   * where an image-only rendition's PDF yielded no text, that the text holds only its page
   * images, and why.
   */
  readonly provenanceNotice?: string;
  /** Document text in the requested format; absent for urls_only and unavailable formats. */
  readonly text?: string;
  /** The rendition markdown `text` came from; absent for the raw formats and when no text. */
  readonly textSource?: TextSource;
  /** Present when the requested text format is unavailable for this application. */
  readonly unavailableNotice?: string;
}

/** Result of parsing a caller-supplied document_url into an application + document number. */
type ParsedDocumentUrl =
  | {
      readonly application: string;
      /** Companion-document filename stem; absent for a main-document rendition. */
      readonly contentName?: string;
      readonly documentNumber: string;
    }
  | { readonly error: string };

/**
 * Percent-decode one path segment, or `undefined` when it carries a malformed escape
 * (`%ZZ`, a truncated `%A`). `decodeURIComponent` throws `URIError` on those, and a native
 * throw here would escape {@link parseDocumentUrl}'s errors-as-values contract and reach the
 * caller as a bare validation error instead of the tool's declared `unsupported_url`.
 */
function decodePathSegment(segment: string): string | undefined {
  try {
    return decodeURIComponent(segment);
  } catch {
    return;
  }
}

/**
 * Parse a caller-supplied `document_url` into `(application, documentNumber)` — errors as
 * values (no throw). Enforces the same origin + `/Dokumente/` allowlist as the service's
 * fetch guard, then reverse-maps the content-path segment to its application. The origin a
 * URL arrived on is not carried forward: the rendition is fetched from the URL the service
 * constructs on the configured content host, which serves the same tree. That is what keeps a
 * `www.` URL readable — `www.` answers automated clients with a bot-check page.
 */
export function parseDocumentUrl(url: string, contentBaseUrl: string): ParsedDocumentUrl {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { error: `"${url}" is not a valid URL` };
  }
  const origins = fetchableOrigins(contentBaseUrl);
  if (!origins.includes(parsed.origin)) {
    return { error: `only ${origins.join(' or ')} URLs are fetchable` };
  }
  if (!parsed.pathname.startsWith('/Dokumente/')) {
    return { error: 'the path is outside the /Dokumente/ tree' };
  }
  const [, segment, rawDocumentNumber, filename, ...rest] = parsed.pathname
    .split('/')
    .filter((part) => part !== '');
  if (segment === undefined || rawDocumentNumber === undefined) {
    return { error: 'the path is not /Dokumente/{segment}/{documentNumber}/…' };
  }
  const app = APPLICATION_BY_SEGMENT.get(segment);
  if (!app) {
    return { error: `path segment "${segment}" is not a recognized RIS application` };
  }
  const documentNumber = decodePathSegment(rawDocumentNumber);
  if (documentNumber === undefined) {
    return { error: `"${rawDocumentNumber}" is not a decodable path segment (malformed % escape)` };
  }
  // A folder URL (…/{segment}/{documentNumber}[/]) carries no trailing filename and resolves
  // fine. A trailing filename addresses one of exactly two things: the main-document
  // rendition, named {documentNumber}.{ext}, or a companion document, named in one of the
  // {@link COMPANION_STEMS} shapes. Anything else — an unknown stem, an unknown extension,
  // deeper nesting — is content this tool would otherwise fetch blind or silently swap for
  // the main document, so it is rejected here. Each of the three causes reports itself: they
  // ask different things of the caller, and a caller who passed a URL a search result handed
  // them learns nothing from being told to pass a URL a search result handed them.
  if (filename !== undefined) {
    const decodedFilename = decodePathSegment(filename);
    if (decodedFilename === undefined) {
      return { error: `"${filename}" is not a decodable filename (malformed % escape)` };
    }
    if (rest.length > 0) {
      return {
        error: `"${decodedFilename}/${rest.join('/')}" nests below the document folder — RIS files every rendition directly in /Dokumente/${segment}/${documentNumber}/, so drop the trailing path`,
      };
    }
    const dot = decodedFilename.lastIndexOf('.');
    const stem = dot === -1 ? decodedFilename : decodedFilename.slice(0, dot);
    const extension = dot === -1 ? '' : decodedFilename.slice(dot + 1).toLowerCase();
    if (!RENDITION_EXTENSIONS.has(extension)) {
      return {
        error: `"${decodedFilename}" does not end in a RIS rendition extension (${[...RENDITION_EXTENSIONS].join(', ')}) — the extension is only checked and then discarded, so pass any rendition URL of the document you want and select the rendition with format`,
      };
    }
    const isMainDocument = stem === documentNumber;
    if (!isMainDocument && !isCompanionStem(stem)) {
      return {
        error: `"${decodedFilename}" is neither ${documentNumber}'s own rendition (${documentNumber}.${extension}) nor one of its companion documents — RIS assigns companion filenames opaquely, so one cannot be composed by hand. Copy a materials[].url from a ris_search_drafts record verbatim, or drop the filename to read ${documentNumber} itself`,
      };
    }
    if (!isMainDocument) {
      return { application: app.code, contentName: stem, documentNumber };
    }
  }
  return { application: app.code, documentNumber };
}

/** Derive the `.pdfsig` (Authentisch) URL from a constructed `.pdf` rendition URL. */
function authenticPdfFrom(pdfUrl: string): string {
  return pdfUrl.replace(/\.pdf$/u, '.pdfsig');
}

/**
 * Construct the rendition URLs for a document from its application's format availability.
 * `buildDocumentContentUrl` throws `ValidationError` for an unsafe document number.
 *
 * A companion document (`contentName`) is published as XML, HTML and PDF on 20,654 of the
 * 23,483 companions in the live Begut + RegV corpus — RTF on 61% of those, the signed
 * `.pdfsig` on none — so those three are what gets constructed. The other 2,829 (12.0%,
 * nearly all Begut covering letters) carry PDF, or PDF and RTF, and nothing else: RIS 404s a
 * rendition it does not list, so the constructed XML and HTML are dead for them and only the
 * PDF resolves — {@link renderDocument} reads its text for `markdown`. Which case a companion
 * falls in is legible only from the search result that listed it, never from the URL, so the
 * same three are built either way.
 */
function buildRenditionUrls(
  service: ReturnType<typeof getRisService>,
  app: RisApplication,
  documentNumber: string,
  contentName?: string,
): { contentUrls: RenditionContentUrls; authenticPdfUrl?: string } {
  if (app.formats === 'none') return { contentUrls: {} }; // BgblAlt — no content URLs to build
  if (contentName !== undefined) {
    const url = (format: RisContentFormat) =>
      service.buildDocumentContentUrl(app.code, documentNumber, format, contentName);
    return { contentUrls: { xml: url('xml'), html: url('html'), pdf: url('pdf') } };
  }
  const pdf = service.buildDocumentContentUrl(app.code, documentNumber, 'pdf');
  const authenticPdfUrl = app.binding === 'authentic' ? authenticPdfFrom(pdf) : undefined;
  if (app.formats === 'authentic_pdf_only') {
    // The signed PDF is the one rendition surfaced. RIS also serves a plain .pdf for these,
    // byte-identical to the .pdfsig, so listing it would name the same artifact twice.
    return { contentUrls: {}, ...(authenticPdfUrl !== undefined && { authenticPdfUrl }) };
  }
  if (app.formats === 'pdf_only') return { contentUrls: { pdf } };
  return {
    contentUrls: {
      xml: service.buildDocumentContentUrl(app.code, documentNumber, 'xml'),
      html: service.buildDocumentContentUrl(app.code, documentNumber, 'html'),
      pdf,
      rtf: service.buildDocumentContentUrl(app.code, documentNumber, 'rtf'),
    },
    ...(authenticPdfUrl !== undefined && { authenticPdfUrl }),
  };
}

/**
 * Compose the `format_unavailable` notice for an application with no text rendition. On a
 * PDF-only application an html or xml request is pointed at `markdown`, which reads the PDF's
 * text; a markdown request gets this notice only when that read failed, and the caller appends
 * why.
 */
function formatUnavailableNotice(
  app: RisApplication,
  format: DocumentFormat,
  urls: { contentUrls: RenditionContentUrls; authenticPdfUrl?: string },
): string {
  const markdownPointer =
    format === 'markdown' ? '' : ' format: markdown returns the text extracted from it.';
  if (app.formats === 'authentic_pdf_only') {
    return `${app.code} publishes only the signed authentic PDF (amtssigniert, .pdfsig) — no ${format} rendition exists. Fetch the authentic PDF from authentic_pdf_url${urls.authenticPdfUrl !== undefined ? ` (${urls.authenticPdfUrl})` : ''}.${markdownPointer}`;
  }
  if (app.formats === 'pdf_only') {
    return `${app.code} publishes a PDF only — no ${format} rendition exists. Fetch the PDF from content_urls.pdf${urls.contentUrls.pdf !== undefined ? ` (${urls.contentUrls.pdf})` : ''}.${markdownPointer}`;
  }
  return `${app.code} carries no content URLs in RIS — it is metadata-only, with document scans hosted by the Austrian National Library (ÖNB). Retrieve the record and its ÖNB scan link via ris_search_gazette or ris_lookup_citation; RIS serves no fetchable rendition here.`;
}

/**
 * Ceiling on a PDF read for its text. Over it the call degrades to the `format_unavailable`
 * notice, so a ceiling set too low costs text, never a failure.
 */
const PDF_MAX_BYTES = 16 * 1024 * 1024;

/**
 * One wall-clock budget for a call that reads a PDF's text, counted from the call's start: the
 * html fetch a companion makes before it falls back to its PDF, the PDF fetch, the wait for the
 * extraction slot, and the extraction. Sized to end inside the MCP SDK's default request timeout.
 */
const PDF_TEXT_BUDGET_MS = 48_000;

/**
 * Budget an extraction needs left before it may start: the PDF fetch and the wait for the
 * extraction slot both end this far short of the budget, and extraction starts only on a live
 * caller signal with at least this much left.
 */
const EXTRACTION_HEADROOM_MS = 10_000;

/** What extraction loses, said on every result built from a PDF's text. */
const PDF_TEXT_CAVEAT =
  'Extraction can put line breaks, tables, and footnotes out of order, and a "--- Page N of M ---" line opens each page.';

/** The `format_unavailable` reason for a PDF read that ran out of the call's budget. */
const PDF_OUT_OF_TIME =
  'it could not be fetched and read within this call’s time budget — retry the call';

/**
 * Whether this call holds the process-wide PDF extraction slot. Extractions run one at a time:
 * calls queue for the slot in arrival order, each waiter's grant in {@link extractionWaiters}.
 */
let extractionBusy = false;
const extractionWaiters: (() => void)[] = [];

/**
 * Wait for the extraction slot: `true` once this call holds it (free it with
 * {@link releaseExtractionSlot}), `false` if `waitMs` passes first. Rejects as cancelled when
 * `signal` aborts first.
 */
function acquireExtractionSlot(signal: AbortSignal, waitMs: number): Promise<boolean> {
  if (!extractionBusy) {
    extractionBusy = true;
    return Promise.resolve(true);
  }
  return new Promise((resolve, reject) => {
    const cancelled = () =>
      requestCancelled('The request was cancelled while it waited to extract the PDF text.');
    if (signal.aborted) {
      reject(cancelled());
      return;
    }
    const leave = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      const index = extractionWaiters.indexOf(grant);
      if (index !== -1) extractionWaiters.splice(index, 1);
    };
    const grant = (): void => {
      leave();
      resolve(true);
    };
    const onAbort = (): void => {
      leave();
      reject(cancelled());
    };
    const timer = setTimeout(() => {
      leave();
      resolve(false);
    }, waitMs);
    extractionWaiters.push(grant);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Hand the extraction slot to the longest-waiting call, or free it. */
function releaseExtractionSlot(): void {
  const next = extractionWaiters.shift();
  if (next === undefined) extractionBusy = false;
  else next();
}

/** The `format_unavailable` reason for a PDF fetch failure the call degrades on, else none. */
function pdfFetchFailure(error: unknown): string | undefined {
  if (!(error instanceof McpError)) return;
  if (error.data?.reason === 'content_too_large') {
    return `the PDF is over the ${PDF_MAX_BYTES}-byte ceiling for text extraction`;
  }
  if (error.code === JsonRpcErrorCode.Timeout) return PDF_OUT_OF_TIME;
  if (isUnretryableUpstream(error)) {
    return 'the content host answers the request the same way every time, so retrying will not help';
  }
  if (error.code === JsonRpcErrorCode.ServiceUnavailable) {
    return 'the content host failed to return it — retry after a short delay';
  }
  if (error.code === JsonRpcErrorCode.RateLimited) {
    return `the content host is limiting requests. ${throttleAdvice(error).replace(/\.$/u, '')}`;
  }
  // The PDF is the only fetch a PDF-only application's markdown makes, and that answer was this
  // notice before the PDF was read at all: a host that challenges automated clients, or refuses
  // the request any other way short of a 404, degrades it.
  if (error.data?.reason === 'content_host_blocked') {
    return 'the content host refused automated access, answering with a bot-check page instead of the PDF, so retrying will not help';
  }
  const status = error.data?.status;
  if (typeof status === 'number' && error.code !== JsonRpcErrorCode.NotFound) {
    return `the content host answered HTTP ${status}`;
  }
  return;
}

/** A PDF's text with a `--- Page N of M ---` line before each page, or why there is none. */
type PdfTextOutcome =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'unavailable'; readonly reason: string };

/**
 * Fetch a PDF and extract its text — the reading path for a document whose only readable
 * rendition is a PDF. Everything that bounds the call is checked before extraction starts: the
 * fetch reads at most {@link PDF_MAX_BYTES}, the fetch and the wait for the extraction slot both
 * end {@link EXTRACTION_HEADROOM_MS} short of `deadlineAt`, and extraction starts only on a live
 * signal. A PDF that cannot be fetched in time, fails upstream, is refused by the content host
 * (its bot check or any HTTP status but 404), is over the ceiling, cannot be read, or has no text
 * on any page comes back `unavailable` with the reason; a 404 (`NotFound`), a missing extractor
 * (`ConfigurationError`), and the caller's cancellation throw. No OCR.
 */
async function readPdfText(url: string, deadlineAt: number, ctx: Context): Promise<PdfTextOutcome> {
  const outOfTime = { kind: 'unavailable', reason: PDF_OUT_OF_TIME } as const;
  const fetchMs = deadlineAt - EXTRACTION_HEADROOM_MS - Date.now();
  if (fetchMs <= 0) return outOfTime;
  let bytes: Uint8Array;
  try {
    ({ bytes } = await getRisService().fetchDocumentBytes(url, ctx, {
      deadlineMs: fetchMs,
      maxBytes: PDF_MAX_BYTES,
    }));
  } catch (error) {
    const reason = ctx.signal.aborted ? undefined : pdfFetchFailure(error);
    if (reason === undefined) throw error;
    return { kind: 'unavailable', reason };
  }

  const waitMs = deadlineAt - EXTRACTION_HEADROOM_MS - Date.now();
  if (!(await acquireExtractionSlot(ctx.signal, waitMs))) return outOfTime;
  let pages: string[];
  try {
    if (ctx.signal.aborted) {
      throw requestCancelled('The request was cancelled before the PDF text was extracted.');
    }
    if (deadlineAt - Date.now() < EXTRACTION_HEADROOM_MS) return outOfTime;
    const { text } = await pdfParser.extractText(bytes, undefined, ctx);
    pages = Array.isArray(text) ? text : [text];
  } catch (error) {
    if (error instanceof McpError && error.data?.reason === 'pdf_text_extract_failed') {
      return { kind: 'unavailable', reason: 'the file could not be read as a PDF' };
    }
    throw error;
  } finally {
    releaseExtractionSlot();
  }

  if (pages.every((page) => page.trim() === '')) {
    return {
      kind: 'unavailable',
      reason: `none of its ${pages.length} pages carries a text layer (a scanned document), and no OCR is performed`,
    };
  }
  return {
    kind: 'text',
    text: pages
      .map((page, i) => `--- Page ${i + 1} of ${pages.length} ---\n${page.trim()}`)
      .join('\n\n'),
  };
}

/** `base` carrying `text` and its byte size, logged once; `extra` adds the text's provenance. */
function withText(
  base: DocumentRendition,
  text: string,
  ctx: Context,
  extra: Pick<DocumentRendition, 'provenanceNotice' | 'textSource'> = {},
): DocumentRendition {
  const byteSize = new TextEncoder().encode(text).length;
  ctx.log.info('Document rendered', {
    application: base.application,
    byteSize,
    format: base.format,
    ...(extra.textSource !== undefined && { textSource: extra.textSource }),
  });
  return { ...base, byteSize, text, ...extra };
}

/**
 * Turn {@link readPdfText}'s outcome into a rendition: the text, `textSource: 'pdf'`, and the
 * provenance notice `pdf` names; or, when there is no text, the `format_unavailable` notice
 * `pdf` names plus the reason.
 */
async function pdfRendition(
  base: DocumentRendition,
  pdf: { readonly provenance: string; readonly unavailable: string; readonly url: string },
  deadlineAt: number,
  ctx: Context,
): Promise<DocumentRendition> {
  const outcome = await readPdfText(pdf.url, deadlineAt, ctx);
  if (outcome.kind === 'unavailable') {
    return {
      ...base,
      unavailableNotice: `${pdf.unavailable} Its text could not be extracted: ${outcome.reason}.`,
    };
  }
  return withText(base, outcome.text, ctx, {
    provenanceNotice: pdf.provenance,
    textSource: 'pdf',
  });
}

/**
 * One addressable entry of a rendered RIS document. Three kinds, never mixed in one roster
 * (see {@link addressableSections}): a `section` is a §/Artikel/Anlage unit sliced from its
 * heading up to the next; a `heading` is the same slice under a heading of the document's own, in
 * a document not divided into such units, cut into parts where it is over the budget; a `window`
 * is a contiguous byte slice of a document carrying fewer than two headings at all. A section or
 * heading roster opens with a `Präambel` when the document opens with text before its first
 * heading.
 */
export interface DocumentSection {
  /** UTF-8 byte size of the entry's text. */
  readonly bytes: number;
  /** Which roster this entry belongs to — see {@link addressableSections}. */
  readonly kind: 'section' | 'heading' | 'window';
  /**
   * Entry identifier — for a section, a §/Artikel/Anlage marker, article-qualified so names stay
   * apart (see {@link entryHeadings}); for a heading, its text, a part of one ending
   * ` (Part n of N)` (see {@link headingRoster}); either suffixed ` [n]` where it repeats further
   * down; for a window, `Part n of N`.
   */
  readonly name: string;
  /** The entry's text: heading to next heading for a section or heading, line to line for a window. */
  readonly text: string;
}

/**
 * A paragraph (§ / §§), article (Artikel / Art.), or annex (Anlage) marker opening a heading's
 * text — the structural markers of Austrian legal text — and its number. Matched against the
 * rest of the heading line as captured, and case-insensitive, exactly as every outline before
 * 0.6.3 read it, so the names those outlines listed stay reproducible.
 */
const MARKER =
  /^(?:§§?[ \t]*\d+[ \t]*[a-z]?|Art(?:ikel|\.)[ \t]*[\dIVXLC]+[ \t]*[a-z]?|Anlage(?:[ \t]+[\dA-Za-z]+)?)/i;

/** The characters statutory text writes right after a § or Artikel marker, blanks aside. */
const STATUTORY_FOLLOWERS = new Set(['.', '„', '“', '"', '^']);

const SPACE = 0x20;
const TAB = 0x09;
const NEWLINE = 0x0a;
const CARRIAGE_RETURN = 0x0d;
const LINE_SEP = 0x2028;
const PARA_SEP = 0x2029;
const HASH = 0x23;
const SECTION_SIGN = 0xa7;

/**
 * UTF-8 byte length of `text.slice(start, end)`, as `TextEncoder` would encode it — a lone
 * surrogate as U+FFFD's three bytes — counted without slicing or encoding: a roster sizes every
 * entry and every line of a window cut, and an allocation each costs more than the count.
 */
function utf8LengthRange(text: string, start: number, end: number): number {
  let bytes = 0;
  for (let i = start; i < end; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (
      code >= 0xd800 &&
      code < 0xdc00 &&
      i + 1 < end &&
      (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00
    ) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

/** UTF-8 byte length of `text` without encoding ({@link utf8LengthRange}). */
function utf8Length(text: string): number {
  return utf8LengthRange(text, 0, text.length);
}

/** Whether `code` is a blank as CommonMark reads one in a heading: a space or a tab. */
function isBlank(code: number): boolean {
  return code === SPACE || code === TAB;
}

/** Whether `code` ends a line under JavaScript multiline semantics (`\n`, `\r`, U+2028, U+2029). */
function isLineBreak(code: number): boolean {
  return code === NEWLINE || code === CARRIAGE_RETURN || code === LINE_SEP || code === PARA_SEP;
}

/** Offset of the next line break at or after `from`, or `text.length` if none. */
function findLineEnd(text: string, from: number, hasOtherBreaks: boolean): number {
  const len = text.length;
  if (!hasOtherBreaks) {
    let i = from;
    while (i < len && text.charCodeAt(i) !== NEWLINE) i += 1;
    return i;
  }
  for (let i = from; i < len; i += 1) {
    if (isLineBreak(text.charCodeAt(i))) return i;
  }
  return len;
}

/** Offset immediately past the line break at `lineEnd`, collapsing `\r\n` as one break. */
function nextLineStart(text: string, lineEnd: number, hasOtherBreaks: boolean): number {
  return hasOtherBreaks &&
    text.charCodeAt(lineEnd) === CARRIAGE_RETURN &&
    text.charCodeAt(lineEnd + 1) === NEWLINE
    ? lineEnd + 2
    : lineEnd + 1;
}

/** Whether `text.slice(start, end)` carries any non-whitespace character, without slicing ASCII. */
function hasNonWhitespace(text: string, start: number, end: number): boolean {
  for (let i = start; i < end; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= SPACE) {
      if (
        code !== SPACE &&
        code !== TAB &&
        code !== NEWLINE &&
        code !== CARRIAGE_RETURN &&
        code !== 0x0b &&
        code !== 0x0c
      ) {
        return true;
      }
      continue;
    }
    if (code < 0xa0) return true;
    return text.slice(i, end).trim() !== '';
  }
  return false;
}

/**
 * Whether a heading opening with `marker` is shaped as statutory text writes a section heading —
 * the heading-shape rule. An Anlage heading always is, its title included. A § or Artikel
 * heading is when the marker ends the heading or is followed, past any blanks, by a period or a
 * quotation mark (`§ 5a.`, `§ 2 „Begriff“`); a word or `(` after it (`Art. 33 Betrieb des …`,
 * `Artikel 2 (Änderung des …)`) marks a note naming a provision, as a draft's explanatory notes
 * head theirs. The marker pattern is greedy and anchored, so it is the only reading to judge.
 */
function isStatutory(marker: string, text: string): boolean {
  if (/^Anlage/i.test(marker)) return true;
  let at = marker.length;
  while (at < text.length && isBlank(text.charCodeAt(at))) at += 1;
  return at >= text.length || STATUTORY_FOLLOWERS.has(text.charAt(at));
}

/** The German quotation marks that open and close quoted text: „ and “. */
const OPENING_QUOTE = 0x201e;
const CLOSING_QUOTE = 0x201c;

/**
 * The outermost „…“ quotations in `text`, as `[open, close]` code-unit offsets in document
 * order. Nesting is counted, so a quotation spans to the “ that closes its own „. A “ with no
 * open „ closes nothing, and a „ that never closes quotes nothing. ‚…‘ only ever nests inside
 * „…“ and straight quotes cannot be paired by direction, so neither is read.
 */
function quotations(text: string): [number, number][] {
  const first = text.indexOf('\u201e');
  if (first === -1) return [];
  const open: number[] = [];
  const outermost: [number, number][] = [];
  for (let index = first; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === OPENING_QUOTE) {
      open.push(index);
      continue;
    }
    if (code !== CLOSING_QUOTE) continue;
    const start = open.pop();
    if (start === undefined) continue;
    // A closing quotation contains every one that closed since its „, which all opened later.
    while ((outermost.at(-1)?.[0] ?? -1) > start) outermost.pop();
    outermost.push([start, index]);
  }
  return outermost;
}

/**
 * One non-empty ATX heading: its offset (the start of its line), its text, whether its line is
 * indented, and whether a „…“ quotation holds it.
 */
interface Heading {
  /** Indented headings are read since 0.6.3; the names of earlier outlines never saw them. */
  readonly indented: boolean;
  readonly index: number;
  readonly quoted: boolean;
  /** Non-empty heading text as CommonMark reads it (trailing blanks and closing `#` dropped). */
  readonly text: string;
}

/**
 * A heading opening with a §/Artikel/Anlage marker — what every outline before 0.6.3 read as a
 * section heading, whatever followed the marker.
 */
interface HeadingMark extends Omit<Heading, 'text'> {
  /** The marker, whitespace runs collapsed. */
  readonly marker: string;
  /** Whether the heading-shape rule reads it as a section heading ({@link isStatutory}). */
  readonly statutory: boolean;
}

/** Every non-empty heading in `text` and, of those, every one opening with a marker, in document order. */
interface HeadingScan {
  readonly headings: readonly Heading[];
  readonly marks: readonly HeadingMark[];
}

/**
 * Read every non-empty ATX heading in `text` in one linear pass, each marked quoted or not.
 * Every roster a call resolves — the current one, 0.6.2's, and 0.6.1's quoted headings — reads
 * this one scan.
 *
 * CommonMark ATX rules: up to three leading spaces (four spaces or a tab open a code block,
 * never a heading; RIS indents some of a translation's headings one space, ` ### § 7a.`), one to
 * six `#`, then a space/tab and text with trailing blanks and any closing `#` run preceded by a
 * blank (or filling the line) dropped. Empty headings (`#`, `##   `, `## ##`) never match
 * `MARKER`, open roster entries, or enter `formerEntries`/`quotedHeadings`, so they are skipped
 * without allocating.
 *
 * A heading is quoted when a quotation opens before its line, or opens with its text and runs
 * past its line: an amending act opens each quoted replacement on its first heading's line
 * (`## „Notifizierung …`), so that heading is replacement text as much as the ones after it. A
 * marker heading's text opens with its marker, never with „, so only the heading roster sees the
 * second case.
 */
function scanHeadings(text: string): HeadingScan {
  const quoted = quotations(text);
  const hasQuotes = quoted.length > 0;
  const hasOtherBreaks = text.includes('\r') || text.includes('\u2028') || text.includes('\u2029');
  let next = 0; // the first quotation that does not end before the heading being judged
  const headings: Heading[] = [];
  const marks: HeadingMark[] = [];
  const len = text.length;
  let pos = 0;

  while (pos < len) {
    const lineStart = pos;
    const lead = text.charCodeAt(pos);
    if (lead !== HASH && lead !== SPACE) {
      pos = nextLineStart(text, findLineEnd(text, pos, hasOtherBreaks), hasOtherBreaks);
      continue;
    }

    let at = pos;
    let spaces = 0;
    while (spaces < 3 && at < len && text.charCodeAt(at) === SPACE) {
      spaces += 1;
      at += 1;
    }
    if (at >= len || text.charCodeAt(at) !== HASH) {
      pos = nextLineStart(text, findLineEnd(text, at, hasOtherBreaks), hasOtherBreaks);
      continue;
    }

    const hashStart = at;
    while (at < len && text.charCodeAt(at) === HASH && at - hashStart < 7) at += 1;
    if (at - hashStart > 6 || at >= len || !isBlank(text.charCodeAt(at))) {
      pos = nextLineStart(text, findLineEnd(text, at, hasOtherBreaks), hasOtherBreaks);
      continue;
    }

    while (at < len && isBlank(text.charCodeAt(at))) at += 1;
    const restStart = at;
    const lineEnd = findLineEnd(text, restStart, hasOtherBreaks);
    pos = nextLineStart(text, lineEnd, hasOtherBreaks);
    if (restStart === lineEnd) continue;

    let end = lineEnd;
    while (end > restStart && isBlank(text.charCodeAt(end - 1))) end -= 1;
    let run = end;
    while (run > restStart && text.charCodeAt(run - 1) === HASH) run -= 1;
    if (run < end && (run === restStart || isBlank(text.charCodeAt(run - 1)))) {
      end = run;
      while (end > restStart && isBlank(text.charCodeAt(end - 1))) end -= 1;
    }
    if (end === restStart) continue;

    const firstCode = text.charCodeAt(restStart);
    const lastCode = text.charCodeAt(end - 1);
    const raw = text.slice(restStart, end);
    const headingStr =
      firstCode > SPACE && firstCode < 0xa0 && lastCode > SPACE && lastCode < 0xa0
        ? raw
        : raw.trim();
    if (headingStr === '') continue;

    let isQuoted = false;
    if (hasQuotes) {
      while ((quoted[next]?.[1] ?? Number.POSITIVE_INFINITY) < lineStart) next += 1;
      const pair = quoted[next];
      isQuoted =
        pair !== undefined &&
        (pair[0] < lineStart || (pair[0] === restStart && pair[1] >= lineEnd));
    }
    const indented = spaces > 0;
    headings.push({ index: lineStart, indented, quoted: isQuoted, text: headingStr });

    // Every MARKER match starts at `restStart` with `§`, `Ar…` (`Art.`/`Artikel`), or `An…` (`Anlage`).
    const mayBeMarker =
      firstCode === SECTION_SIGN ||
      ((firstCode === 0x41 || firstCode === 0x61) &&
        headingStr.length >= 5 &&
        ((text.charCodeAt(restStart + 1) | 0x20) === 0x72 ||
          (text.charCodeAt(restStart + 1) | 0x20) === 0x6e));
    if (!mayBeMarker) continue;
    const marker = MARKER.exec(headingStr)?.[0];
    if (marker === undefined) continue;
    marks.push({
      index: lineStart,
      indented,
      marker: /\t| {2}|[ \t]$/u.test(marker) ? marker.replace(/[ \t]+/gu, ' ').trim() : marker,
      quoted: isQuoted,
      statutory: isStatutory(marker, headingStr),
    });
  }
  return { headings, marks };
}

/** A heading's offset, the name it is listed under, and whether a quotation holds it. */
interface NamedMark {
  readonly index: number;
  name: string;
  readonly quoted: boolean;
}

/**
 * Name each heading by its marker, a § qualified by the article or annex heading before it
 * (`Artikel 25 § 39`) so names stay apart across a bill that amends many laws.
 */
function qualifyHeadings(marks: readonly HeadingMark[]): NamedMark[] {
  let container = '';
  return marks.map(({ index, marker, quoted }) => {
    // A marker opens with § or with an Artikel, Art., or Anlage marker in either case.
    const isContainer = !marker.startsWith('§');
    if (isContainer) container = marker;
    const name = !isContainer && container !== '' ? `${container} ${marker}` : marker;
    return { index, name, quoted };
  });
}

/**
 * Append `${open}${n}${close}` to the n-th occurrence of each name, from the second on, mutating
 * a freshly built item array in place so every entry carries a name of its own. Where that
 * suffixed name is one an entry already carries — a heading reading `Allgemeines [2]` with
 * `Allgemeines` repeated before it — n counts on past it; every name is taken before numbering
 * starts, so a numbered name never takes one an entry further down carries. Delimiter-wrapped
 * suffixes (` [n]`, ` (n)`) make `(base, n) → ${base}${open}${n}${close}` injective, so a
 * generated name can collide only with an original entry already carrying `${open}<n>${close}`
 * for that base — tracked as integers per base so skipping a numbered chain allocates no strings.
 * Each name's count resumes where its last search stopped, keeping the pass linear.
 */
function numberRepeats<T extends { name: string }>(items: T[], open: string, close: string): T[] {
  const seen = new Set<string>();
  let repeats: Map<string, number> | undefined;
  let takenNums: Map<string, Set<number>> | undefined;
  for (const item of items) {
    const name = item.name;
    if (seen.has(name)) {
      repeats ??= new Map();
      repeats.set(name, 0);
      continue;
    }
    seen.add(name);
    if (!name.endsWith(close)) continue;
    const end = name.length - close.length;
    let d = end;
    while (d > 0) {
      const code = name.charCodeAt(d - 1);
      if (code < 0x30 || code > 0x39) break;
      d -= 1;
    }
    if (
      d < end &&
      name.charCodeAt(d) !== 0x30 &&
      d >= open.length &&
      name.startsWith(open, d - open.length)
    ) {
      const num = Number(name.slice(d, end));
      if (num >= 2 && Number.isSafeInteger(num)) {
        const base = name.slice(0, d - open.length);
        takenNums ??= new Map();
        let set = takenNums.get(base);
        if (set === undefined) {
          set = new Set();
          takenNums.set(base, set);
        }
        set.add(num);
      }
    }
  }
  if (repeats === undefined) return items;
  for (const item of items) {
    const base = item.name;
    const last = repeats.get(base);
    if (last === undefined) continue;
    if (last === 0) {
      repeats.set(base, 1);
      continue;
    }
    let n = last + 1;
    const taken = takenNums?.get(base);
    if (taken !== undefined) {
      while (taken.has(n)) n += 1;
    }
    repeats.set(base, n);
    item.name = `${base}${open}${n}${close}`;
  }
  return items;
}

/**
 * The headings that open entries, named. A heading repeating the name of the entry heading
 * right before it continues that entry: a translation prints each heading in German and then
 * in English, interleaving the two languages paragraph by paragraph, so the repeat is the same
 * provision and a split would leave each half a fragment. A name repeated further apart takes
 * ` [n]`, n counting its entries; a marker holds no bracket, so that name is never another
 * entry's. Brackets, because Austrian citation reads `§ 1 (2)` as § 1 Abs. 2.
 */
function entryHeadings(marks: readonly HeadingMark[]): NamedMark[] {
  const named = qualifyHeadings(marks);
  return numberRepeats(
    named.filter((mark, i) => mark.name !== named[i - 1]?.name),
    ' [',
    ']',
  );
}

/**
 * The names outlines listed before 0.6.3, which read every marker heading whatever followed the
 * marker, read no indented heading, and suffixed every repeated name ` (n)` —
 * {@link quotedSpans} and {@link formerEntries} answer them.
 */
function formerNames(marks: readonly HeadingMark[]): NamedMark[] {
  return numberRepeats(qualifyHeadings(marks.filter((mark) => !mark.indented)), ' (', ')');
}

/**
 * Segment rendered document text into its §/Artikel/Anlage sections. Each section heading — a
 * marker heading the heading-shape rule ({@link isStatutory}) reads as one — starts a section
 * running to the next; text before the first becomes `Präambel`. A heading inside a „…“
 * quotation — the replacement text an amending act quotes, new articles and §§ included — is part
 * of the section that quotes it, not a section of its own. Sections are named, and a translation's
 * second-language headings merged into the sections they repeat, by {@link entryHeadings}.
 * Returns `[]` when the text carries no section heading outside quotations (e.g. a raw html/xml
 * rendition) — the caller reads that as "nothing to outline".
 */
export function segmentDocument(text: string): DocumentSection[] {
  return entriesOf(
    text,
    sizedSpans(text, markSpans(text, sectionHeadings(scanHeadings(text)))),
    'section',
  );
}

/** The headings that open a document's §/Artikel/Anlage sections, named. */
function sectionHeadings(scan: HeadingScan): NamedMark[] {
  return entryHeadings(scan.marks.filter((mark) => mark.statutory && !mark.quoted));
}

/** An entry's name and the code-unit span of its text. */
interface EntrySpan {
  readonly end: number;
  readonly name: string;
  readonly start: number;
}

/** An entry span paired with the UTF-8 byte size of its slice. */
interface SizedSpan extends EntrySpan {
  readonly bytes: number;
}

/** An unsplit oversized section paired with the sub-entries it expanded into. */
interface SplitParent {
  readonly entries: readonly string[];
  readonly span: EntrySpan;
}

/** A resolved roster before any entry text is sliced. */
interface Roster {
  readonly entries: readonly SizedSpan[];
  readonly kind: DocumentSection['kind'] | undefined;
  readonly splitParents?: ReadonlyMap<string, SplitParent>;
}

/** Pair each span with the UTF-8 byte size of its slice, without slicing `text`. */
function sizedSpans(text: string, spans: readonly EntrySpan[]): SizedSpan[] {
  const out: SizedSpan[] = [];
  for (const { name, start, end } of spans) {
    out.push({ name, start, end, bytes: utf8LengthRange(text, start, end) });
  }
  return out;
}

/** Slice `text` into the entries `spans` mark out, each of `kind`. */
function entriesOf(
  text: string,
  spans: readonly SizedSpan[],
  kind: DocumentSection['kind'],
): DocumentSection[] {
  const out: DocumentSection[] = [];
  for (const { name, start, end, bytes } of spans) {
    out.push({ kind, name, text: text.slice(start, end), bytes });
  }
  return out;
}

/**
 * The span each mark opens, running to the next mark, under the mark's name; text before the
 * first mark is a `Präambel` span unless it is blank.
 */
function markSpans(
  text: string,
  marks: readonly { readonly index: number; readonly name: string }[],
): EntrySpan[] {
  const firstMark = marks[0];
  if (firstMark === undefined) return [];
  const spans: EntrySpan[] = [];
  if (hasNonWhitespace(text, 0, firstMark.index)) {
    spans.push({ name: 'Präambel', start: 0, end: firstMark.index });
  }
  for (let i = 0; i < marks.length; i += 1) {
    const mark = marks[i];
    if (mark === undefined) continue;
    spans.push({
      name: mark.name,
      start: mark.index,
      end: marks[i + 1]?.index ?? text.length,
    });
  }
  return spans;
}

/**
 * The entries 0.6.2's outline listed, with the span each selected, so a `sections:[…]` name
 * copied from that outline still returns the same passage: its sections — marker headings outside
 * quotations, named by {@link formerNames} — where there were at least two, else the byte windows
 * of a markdown rendition, cut only when a `wanted` name is shaped as one ({@link WINDOW_NAME}).
 * A lone marker heading was never an entry of that outline, so it answers nothing.
 */
function formerEntries(
  text: string,
  format: DocumentFormat,
  scan: HeadingScan,
  wanted: ReadonlySet<string>,
): EntrySpan[] {
  if (scan.marks.length > 0) {
    const sections = markSpans(text, formerNames(scan.marks.filter((mark) => !mark.quoted)));
    if (sections.length >= 2) return sections;
  }
  if (format !== 'markdown') return [];
  for (const name of wanted) {
    if (WINDOW_NAME.test(name)) return windowRange(text, 0, text.length, OUTLINE_BUDGET_BYTES);
  }
  return [];
}

/**
 * A heading inside a „…“ quotation, under the name an outline gave it before quotations were
 * read, and the code-unit span of its passage.
 */
export interface QuotedHeading {
  /** End of its passage: the next heading, or the “ closing its quotation, whichever comes first. */
  readonly end: number;
  readonly name: string;
  /** Offset of the heading. */
  readonly start: number;
}

/**
 * Offset of the “ that closes the innermost quotation open at `from`, scanning no further than
 * `limit`; `limit` when none closes before it. Quotations opening after `from` are counted so
 * their closers pass, which pairs each “ with the „ {@link quotations} pairs it with.
 */
function quotationClose(text: string, from: number, limit: number): number {
  let depth = 0;
  for (let index = from; index < limit; index += 1) {
    const code = text.charCodeAt(index);
    if (code === OPENING_QUOTE) depth += 1;
    else if (code === CLOSING_QUOTE) {
      if (depth === 0) return index;
      depth -= 1;
    }
  }
  return limit;
}

/**
 * The headings {@link segmentDocument} leaves inside the section quoting them, each named as if
 * no heading were quoted — the name an outline listed it under before quotations were read
 * (0.6.1 and earlier) — so a `sections:[…]` name copied from such an outline still selects its
 * passage. Each passage runs from its heading to the next heading, quoted or not, or to the “
 * closing the innermost quotation open at the heading, whichever comes first. Headings are read
 * as 0.6.1 read them — every marker heading, whatever follows the marker — so an indented one
 * neither names nor ends a passage. Each scan stops at the next heading, so the whole pass reads
 * the text once.
 */
export function quotedHeadings(text: string): QuotedHeading[] {
  return quotedSpans(text, scanHeadings(text));
}

/** {@link quotedHeadings} over a scan already read. */
function quotedSpans(text: string, scan: HeadingScan): QuotedHeading[] {
  if (scan.marks.length === 0) return [];
  const marks = formerNames(scan.marks);
  return marks.flatMap((mark, i) => {
    if (!mark.quoted) return [];
    const limit = marks[i + 1]?.index ?? text.length;
    return [{ name: mark.name, start: mark.index, end: quotationClose(text, mark.index, limit) }];
  });
}

/**
 * Shape of a window name. A section name always opens with a §/Artikel/Anlage marker and a
 * heading roster names the parts of an entry `<heading> (Part n of N)`, so a bare `Part n of N`
 * identifies a window roster on a surface that carries only names and byte sizes. Only a
 * heading whose own text reads `Part n of N` could carry one too; no RIS rendition measured does.
 */
const WINDOW_NAME = /^Part \d+ of \d+$/u;

/** Shape of the name of a part an over-budget entry is cut into. */
const PART_NAME = / \(Part \d+ of \d+\)$/u;

/** Delimiter between a split §/Artikel/Anlage section name and its inner-heading sub-entry name. */
const SUB_SECTION_SEP = ' — ';

/**
 * Span-only counterpart to {@link windowDocument}: cuts `text.slice(rangeStart, rangeEnd)` into
 * near-even line-bounded windows using line-start offsets and cumulative UTF-8 bytes in one pass,
 * without `split('\n')`, repeated `utf8Length`, or slicing unused strings.
 */
function windowRange(
  text: string,
  rangeStart: number,
  rangeEnd: number,
  budget: number,
): SizedSpan[] {
  const firstNl = text.indexOf('\n', rangeStart);
  if (firstNl === -1 || firstNl >= rangeEnd) return []; // no line break to cut on

  const lineStarts: number[] = [rangeStart];
  const prefixBytes: number[] = [0];
  let total = 0;
  for (let i = rangeStart; i < rangeEnd; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      total += 1;
      if (code === NEWLINE) {
        lineStarts.push(i + 1);
        prefixBytes.push(total);
      }
    } else if (code < 0x800) {
      total += 2;
    } else if (
      code >= 0xd800 &&
      code < 0xdc00 &&
      i + 1 < rangeEnd &&
      (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00
    ) {
      total += 4;
      i += 1;
    } else {
      total += 3;
    }
  }
  if (total <= budget) return [];
  lineStarts.push(rangeEnd);
  prefixBytes.push(total);
  const lineCount = lineStarts.length - 1;

  /** Line-index boundaries of `count` runs, each targeting an even share of what is left. */
  const cut = (count: number): number[] => {
    const bounds = [0];
    let cursor = 0;
    let consumed = 0;
    for (let remaining = count; remaining > 1; remaining -= 1) {
      const target = (total - consumed) / remaining;
      const limit = lineCount - (remaining - 1); // leave one line per remaining window
      let bytes = 0;
      while (cursor < limit && bytes < target) {
        const next = (prefixBytes[cursor + 1] ?? total) - (prefixBytes[cursor] ?? 0);
        if (bytes > 0 && bytes + next > budget) break;
        bytes += next;
        cursor += 1;
      }
      bounds.push(cursor);
      consumed += bytes;
    }
    bounds.push(lineCount);
    return bounds;
  };

  /** Every run fits the budget, or is the lone over-budget line nothing can split. */
  const fits = (bounds: readonly number[]): boolean => {
    for (let i = 0; i < bounds.length - 1; i += 1) {
      const from = bounds[i] ?? 0;
      const to = bounds[i + 1] ?? lineCount;
      if (to - from > 1 && (prefixBytes[to] ?? total) - (prefixBytes[from] ?? 0) > budget) {
        return false;
      }
    }
    return true;
  };

  // A document with fewer lines than the budget asks windows for cannot have more windows
  // than it has lines — every line over the budget is one nothing can split.
  const floor = Math.min(Math.ceil(total / budget), lineCount);
  let bounds = cut(floor);
  for (let count = floor + 1; count <= lineCount && !fits(bounds); count += 1) {
    bounds = cut(count);
  }

  const runs: { bytes: number; end: number; start: number }[] = [];
  for (let i = 0; i < bounds.length - 1; i += 1) {
    const from = bounds[i] ?? 0;
    const to = bounds[i + 1] ?? lineCount;
    const start = lineStarts[from] ?? rangeStart;
    const end = lineStarts[to] ?? rangeEnd;
    if (start < end) {
      runs.push({ start, end, bytes: (prefixBytes[to] ?? total) - (prefixBytes[from] ?? 0) });
    }
  }
  if (runs.length < 2) return [];
  return runs.map(({ start, end, bytes }, i) => ({
    name: `Part ${i + 1} of ${runs.length}`,
    start,
    end,
    bytes,
  }));
}

/**
 * Cut rendered document text into near-even windows snapped to line boundaries, named
 * `Part 1 of N` … `Part N of N` in document order. The retrieval path for a rendition
 * {@link segmentDocument} cannot split; returns `[]` under the budget and for text that
 * carries no line break to cut on, which the caller reads as "nothing to outline".
 *
 * Even windows rather than fill-the-budget windows: filling leaves a runt tail (a 40,440-byte
 * decision splits 39,602 + 838, buying a round-trip for a scrap) while an even split of the
 * same document is 20,196 + 20,244. Each window's target is the bytes still unassigned over
 * the windows still to cut, so the remainder that snapping to the next line break carries
 * forward is spread across the rest instead of piling onto the tail.
 *
 * Two rules keep the budget a ceiling rather than an aspiration. A window never takes a line
 * that would carry it past the budget, so snapping to the next line break cannot overshoot;
 * and when the tail still lands over — the target sitting just under the budget leaves the
 * last window everything the earlier ones declined — the window count rises until every
 * window fits. A line longer than the budget is the exception, and the reason the count stops
 * rising rather than climbing to one window per line: splitting inside a line would put the
 * cut where the caller cannot see it, so such a line sits alone in a window that goes over.
 *
 * Window bytes sum to the document's byte size exactly — the windows concatenate back to the
 * input, so nothing is dropped or double-counted.
 */
export function windowDocument(text: string, budget: number): DocumentSection[] {
  return entriesOf(text, windowRange(text, 0, text.length, budget), 'window');
}

/**
 * Window `span` into `<name> (Part n of N)` parts when it exceeds {@link OUTLINE_BUDGET_BYTES},
 * returning `undefined` when it fits or carries no line break to cut on.
 */
function windowEntry(text: string, span: SizedSpan): SizedSpan[] | undefined {
  if (span.bytes <= OUTLINE_BUDGET_BYTES) return undefined;
  const parts = windowRange(text, span.start, span.end, OUTLINE_BUDGET_BYTES);
  if (parts.length === 0) return undefined;
  return parts.map((part) => ({
    name: `${span.name} (${part.name})`,
    start: part.start,
    end: part.end,
    bytes: part.bytes,
  }));
}

/**
 * The roster of a document addressed by its own headings: every heading outside a quotation that
 * has text, named by it as the markdown carries it, a heading repeating the one before continuing
 * its entry as {@link entryHeadings} merges a translation's twins, after a `Präambel` for text
 * before the first. A heading inside a „…“ quotation stays in the entry quoting it. Names are
 * numbered ` [n]` where they repeat further down, `Präambel` among them, so a heading reading
 * `Präambel` is `Präambel [2]` after a preamble. An entry over the budget is cut by
 * {@link windowRange} into parts named `<name> (Part n of N)`, since one heading can hold
 * most of a document — a VfGH decision's `Begründung` runs to 185 KB.
 * Returns `[]` where fewer than two entries open at a heading.
 */
function headingRoster(text: string, headings: readonly Heading[]): SizedSpan[] {
  const spans: { bytes: number; end: number; name: string; start: number }[] = [];
  let headingCount = 0;
  let prevName: string | undefined;
  for (const { index, quoted, text: name } of headings) {
    if (quoted || name === prevName) continue;
    if (headingCount === 0) {
      if (hasNonWhitespace(text, 0, index)) {
        spans.push({ name: 'Präambel', start: 0, end: index, bytes: 0 });
      }
    } else {
      const prev = spans[spans.length - 1];
      if (prev !== undefined) prev.end = index;
    }
    spans.push({ name, start: index, end: text.length, bytes: 0 });
    headingCount += 1;
    prevName = name;
  }
  if (headingCount < 2) return [];
  numberRepeats(spans, ' [', ']');

  let needsSplit = false;
  for (const span of spans) {
    const bytes = utf8LengthRange(text, span.start, span.end);
    span.bytes = bytes;
    if (bytes > OUTLINE_BUDGET_BYTES) needsSplit = true;
  }
  if (!needsSplit) return spans;

  const roster: SizedSpan[] = [];
  for (const span of spans) {
    const parts = windowEntry(text, span);
    if (parts !== undefined) roster.push(...parts);
    else roster.push(span);
  }
  return roster;
}

/**
 * Expand any §/Artikel/Anlage section over {@link OUTLINE_BUDGET_BYTES} inside a markdown section
 * roster: by its own unquoted inner ATX headings (`<section> — <heading>`, `textSource !== 'pdf'`)
 * when at least two exist (adjacent duplicates merged, repeats numbered ` [n]`, a header-only
 * prefix folded into the first sub-entry vs `<section> — Vorspann` when body text precedes it,
 * and any sub-entry still over the budget cut via {@link windowRange} into `(Part n of N)` parts),
 * else directly via {@link windowRange} into `<section> (Part n of N)`. Walks `headings` with one
 * monotonic pointer across section spans so the pass stays linear. Returns the unsplit roster
 * untouched when every section fits the budget.
 */
function expandSectionRoster(
  text: string,
  sections: readonly SizedSpan[],
  textSource: TextSource | undefined,
  headings: readonly Heading[],
): Roster {
  let needsSplit = false;
  for (const section of sections) {
    if (section.bytes > OUTLINE_BUDGET_BYTES) {
      needsSplit = true;
      break;
    }
  }
  if (!needsSplit) return { kind: 'section', entries: sections };

  const allowHeadings = textSource !== 'pdf';
  const hasOtherBreaks =
    allowHeadings && (text.includes('\r') || text.includes('\u2028') || text.includes('\u2029'));
  const entries: SizedSpan[] = [];
  const splitParents = new Map<string, SplitParent>();
  let hIdx = 0;

  for (let sIdx = 0; sIdx < sections.length; sIdx += 1) {
    const section = sections[sIdx];
    if (section === undefined) continue;
    if (section.bytes <= OUTLINE_BUDGET_BYTES) {
      entries.push(section);
      continue;
    }

    let expanded: SizedSpan[] | undefined;
    if (allowHeadings) {
      const isPreamble = sIdx === 0 && section.name === 'Präambel';
      const minIndex = isPreamble ? section.start : section.start + 1;
      while (hIdx < headings.length && (headings[hIdx]?.index ?? 0) < minIndex) hIdx += 1;

      const inner: { index: number; text: string }[] = [];
      let prevName: string | undefined;
      while (hIdx < headings.length) {
        const heading = headings[hIdx];
        if (heading === undefined || heading.index >= section.end) break;
        hIdx += 1;
        if (heading.quoted || heading.text === prevName) continue;
        inner.push({ index: heading.index, text: heading.text });
        prevName = heading.text;
      }

      const firstInner = inner[0];
      if (inner.length >= 2 && firstInner !== undefined) {
        const prefixCheckStart = isPreamble
          ? section.start
          : findLineEnd(text, section.start, hasOtherBreaks);
        const hasVorspann = hasNonWhitespace(text, prefixCheckStart, firstInner.index);

        const subSpans: { bytes: number; end: number; name: string; start: number }[] = [];
        if (hasVorspann) {
          subSpans.push({
            name: `${section.name}${SUB_SECTION_SEP}Vorspann`,
            start: section.start,
            end: firstInner.index,
            bytes: 0,
          });
        }
        for (let i = 0; i < inner.length; i += 1) {
          const current = inner[i];
          if (current === undefined) continue;
          subSpans.push({
            name: `${section.name}${SUB_SECTION_SEP}${current.text}`,
            start: i === 0 && !hasVorspann ? section.start : current.index,
            end: inner[i + 1]?.index ?? section.end,
            bytes: 0,
          });
        }
        numberRepeats(subSpans, ' [', ']');

        expanded = [];
        for (const sub of subSpans) {
          sub.bytes = utf8LengthRange(text, sub.start, sub.end);
          const parts = windowEntry(text, sub);
          if (parts !== undefined) expanded.push(...parts);
          else expanded.push(sub);
        }
      }
    }

    expanded ??= windowEntry(text, section);
    if (expanded !== undefined && expanded.length >= 2) {
      entries.push(...expanded);
      splitParents.set(section.name, {
        span: { name: section.name, start: section.start, end: section.end },
        entries: expanded.map((entry) => entry.name),
      });
    } else {
      entries.push(section);
    }
  }

  return splitParents.size > 0
    ? { kind: 'section', entries, splitParents }
    : { kind: 'section', entries };
}

/**
 * Top-level section name an entry of a section roster belongs to: strips any ` — <sub-entry>`
 * suffix or trailing ` (Part n of N)` window suffix. Top-level section names never contain ` — `
 * or end in ` (Part n of N)`, so the mapping is unambiguous.
 */
function sectionParentName(name: string): string {
  const sep = name.indexOf(SUB_SECTION_SEP);
  if (sep !== -1) return name.slice(0, sep);
  return PART_NAME.test(name) ? name.replace(PART_NAME, '') : name;
}

/**
 * Order a document-order section roster for an outline or `available` list: top-level sections
 * ranked largest-first by whole-section byte size, with each split section's sub-entries kept
 * grouped together in document order. Unsplit rosters sort identically to `b.bytes - a.bytes`.
 */
function orderSectionOutline(entries: readonly SectionMeta[]): SectionMeta[] {
  const groups: {
    readonly entries: SectionMeta[];
    readonly order: number;
    readonly parent: string;
    totalBytes: number;
  }[] = [];
  for (const { name, bytes } of entries) {
    const parent = sectionParentName(name);
    const prev = groups.at(-1);
    if (prev !== undefined && prev.parent === parent) {
      prev.entries.push({ name, bytes });
      prev.totalBytes += bytes;
    } else {
      groups.push({ parent, totalBytes: bytes, order: groups.length, entries: [{ name, bytes }] });
    }
  }
  groups.sort((a, b) => b.totalBytes - a.totalBytes || a.order - b.order);
  const out: SectionMeta[] = [];
  for (const group of groups) {
    for (const entry of group.entries) out.push(entry);
  }
  return out;
}

/**
 * The one roster of what a caller can address in a rendition, by the first rule that yields at
 * least two entries:
 *
 * 1. §/Artikel/Anlage sections, a `Präambel` counted — 0.6.2 listed one section and its
 *    preamble, and a consolidated treaty is often just that, so a heading roster there would
 *    shadow the section's name with an entry holding its heading line alone;
 * 2. over the budget, markdown's own headings ({@link headingRoster}) — a draft's Erläuterungen
 *    (`Zu Z 10 (§ 14 Abs. 3 EU-JZG)`), a decision's `Spruch` and `Begründung`;
 * 3. the byte windows an over-budget markdown document is cut into.
 *
 * Both the outline and the `sections:[…]` selector resolve through here, so every entry the
 * outline advertises is retrievable by name. Headings name a roster only over the budget: under
 * it the document returns whole, and a `sections:[…]` selector on it keeps reading what it read
 * before. Text extracted from a PDF (`textSource: 'pdf'`) is plain text, so a line in it opening
 * with `#` is no heading and rule 2 never reads one.
 *
 * Markdown only, past rule 1. `html` and `xml` are byte-identical passthroughs of the
 * published artifact and a mid-document slice of either is not well-formed, so they are never
 * addressed in pieces: whole under the budget, a `kind: link` result pointing at `content_urls`
 * over it.
 *
 * The two-entry floor matches `outlineOnOverflow`'s own short-circuit: an outline whose only
 * possible `sections` argument returns the same bytes costs a round-trip and buys nothing.
 */
export function addressableSections(
  text: string,
  format: DocumentFormat,
  textSource?: TextSource,
): DocumentSection[] {
  const { kind, entries } = rosterOf(text, format, textSource, scanHeadings(text));
  return kind === undefined ? [] : entriesOf(text, entries, kind);
}

/** {@link addressableSections} over a scan already read, carrying spans without slicing text. */
function rosterOf(
  text: string,
  format: DocumentFormat,
  textSource: TextSource | undefined,
  scan: HeadingScan,
): Roster {
  const spans = markSpans(text, sectionHeadings(scan));
  if (spans.length >= 2) {
    const sections = sizedSpans(text, spans);
    return format === 'markdown'
      ? expandSectionRoster(text, sections, textSource, scan.headings)
      : { kind: 'section', entries: sections };
  }
  if (
    format === 'markdown' &&
    textSource !== 'pdf' &&
    (text.length > OUTLINE_BUDGET_BYTES || utf8Length(text) > OUTLINE_BUDGET_BYTES)
  ) {
    const headings = headingRoster(text, scan.headings);
    if (headings.length > 0) return { kind: 'heading', entries: headings };
  }
  if (format === 'markdown') {
    const windows = windowRange(text, 0, text.length, OUTLINE_BUDGET_BYTES);
    if (windows.length > 0) return { kind: 'window', entries: windows };
  }
  return { kind: undefined, entries: [] };
}

/** A requested name that selected a quoted heading's passage ({@link quotedHeadings}). */
export interface QuotedPick {
  readonly name: string;
  /** The roster entry whose text holds the heading; `undefined` when the document has no roster. */
  readonly within: string | undefined;
}

/** A requested name that selected the passage 0.6.2's outline listed it for ({@link formerEntries}). */
export interface FormerPick {
  /** The roster entries the passage overlaps, in document order; `[]` when the document has no roster. */
  readonly entries: string[];
  readonly name: string;
}

/** A requested name that matched an unsplit parent of an oversized section ({@link expandSectionRoster}). */
export interface SplitPick {
  /** The sub-entries this section expanded into, in document order. */
  readonly entries: string[];
  readonly name: string;
}

/** Outcome of resolving a `sections:[…]` selector against a rendered document. */
export interface SectionSelection {
  /**
   * The document's whole entry roster — what the caller can re-pick from. Top-level sections come
   * largest first (with split sub-entries grouped in document order); headings and windows keep
   * document order (see {@link outlineDocument}).
   */
  readonly available: SectionMeta[];
  /** Requested names no entry or split parent carries that 0.6.2's outline listed, in document order. */
  readonly former: FormerPick[];
  /**
   * Requested names no entry, split parent, or former entry carries that selected a quoted
   * heading's passage, in document order.
   */
  readonly quoted: QuotedPick[];
  /** The kind of entry `available` lists ({@link DocumentSection}); `undefined` when it is empty. */
  readonly roster: DocumentSection['kind'] | undefined;
  /** Requested names that matched an unsplit parent of a split oversized section, in document order. */
  readonly split: SplitPick[];
  /**
   * Text of the matched entries, split parents, and former and quoted passages, in document order
   * and each byte once; `''` when none matched.
   */
  readonly text: string;
  /**
   * Requested names that matched no entry, split parent, former entry, or quoted heading, in the
   * order requested.
   */
  readonly unmatched: string[];
}

/**
 * Resolve a `sections:[…]` selector against rendered document text — the selective-retrieval
 * counterpart to the outline, resolving through the same {@link addressableSections} roster
 * so every advertised name retrieves. The handler re-fetches the document (the upstream query
 * is deterministic, so it reproduces the same text) and slices it to the requested entries.
 * A name matching an unsplit parent of an oversized section resolves to its full unsplit section
 * before 0.6.2 {@link formerEntries} and 0.6.1 {@link quotedHeadings}, reporting its sub-entries
 * in `split`. Otherwise a name no entry carries that an earlier outline listed selects the passage
 * it did: an entry of 0.6.2's outline ({@link formerEntries}), else a quoted heading under the
 * name outlines gave it before quotations were read ({@link quotedHeadings}). Reports the
 * unmatched names and the full roster alongside the matched text so the handler can disclose a
 * mismatch instead of silently returning something the caller didn't ask for.
 */
export function selectDocumentSections(
  text: string,
  want: readonly string[],
  format: DocumentFormat,
  textSource?: TextSource,
): SectionSelection {
  const scan = scanHeadings(text);
  const { kind: roster, entries, splitParents } = rosterOf(text, format, textSource, scan);
  const wanted = new Set(want);
  const requested = [...wanted];
  const available: SectionMeta[] = [];
  const matchedEntries: EntrySpan[] = [];
  const found = new Set<string>();
  const hasWanted = wanted.size > 0;
  for (const entry of entries) {
    available.push({ name: entry.name, bytes: entry.bytes });
    if (hasWanted && wanted.has(entry.name)) {
      matchedEntries.push(entry);
      found.add(entry.name);
    }
  }
  const missing = new Set<string>();
  for (const name of requested) {
    if (!found.has(name)) missing.add(name);
  }

  const splitMatches: SplitParent[] = [];
  if (missing.size > 0 && splitParents !== undefined) {
    for (const name of missing) {
      const parent = splitParents.get(name);
      if (parent === undefined) continue;
      splitMatches.push(parent);
      missing.delete(name);
    }
    splitMatches.sort((a, b) => a.span.start - b.span.start);
  }
  const splitPassages = splitMatches.map((match) => match.span);
  const split: SplitPick[] = splitMatches.map((match) => ({
    name: match.span.name,
    entries: [...match.entries],
  }));

  const formerPassages =
    missing.size > 0
      ? formerEntries(text, format, scan, missing).filter((entry) => missing.has(entry.name))
      : [];
  let first = 0; // the first entry that does not end before the passage being placed
  const former = formerPassages.map(({ name, start, end }) => {
    while ((entries[first]?.end ?? Number.POSITIVE_INFINITY) <= start) first += 1;
    let last = first; // the first entry that starts at or after the passage's end
    while ((entries[last]?.start ?? Number.POSITIVE_INFINITY) < end) last += 1;
    return { name, entries: entries.slice(first, last).map((entry) => entry.name) };
  });
  const formerNamed = new Set(formerPassages.map((passage) => passage.name));
  const stillMissing = new Set([...missing].filter((name) => !formerNamed.has(name)));

  const quotedPassages =
    stillMissing.size > 0
      ? quotedSpans(text, scan).filter((heading) => stillMissing.has(heading.name))
      : [];
  let holder = 0;
  const quoted = quotedPassages.map(({ name, start }) => {
    while ((entries[holder]?.end ?? Number.POSITIVE_INFINITY) <= start) holder += 1;
    return { name, within: entries[holder]?.name };
  });
  const quotedNamed = new Set(quotedPassages.map((passage) => passage.name));

  // No separator: every entry is a contiguous slice that already carries the line break ending
  // it, so a multi-entry selection reassembles the source byte for byte and its size is the sum
  // of the byte sizes the outline advertised. Inserting one would put bytes on the wire that are
  // not in the document — enough, in a table-heavy RIS body, to split a table at the seam and
  // orphan its rows from their header row. A split parent, former, or quoted passage overlapping
  // a selected entry is already in its text, so the spans are merged rather than concatenated.
  const spans = [...matchedEntries, ...splitPassages, ...formerPassages, ...quotedPassages].sort(
    (a, b) => a.start - b.start,
  );
  let reach = 0;
  const pieces: string[] = [];
  for (const { start, end } of spans) {
    const from = Math.max(start, reach);
    if (end > from) pieces.push(text.slice(from, end));
    reach = Math.max(reach, end);
  }

  // Same split as the outline's: a section roster is a menu, so top-level sections rank largest
  // first with each split section's sub-entries grouped in document order; a heading or window
  // roster is a reading sequence and keeps document order.
  const orderedAvailable =
    roster === 'section'
      ? splitParents !== undefined
        ? orderSectionOutline(available)
        : available.sort((a, b) => b.bytes - a.bytes)
      : available;
  return {
    available: orderedAvailable,
    former,
    quoted,
    roster,
    split,
    text: pieces.join(''),
    unmatched: requested.filter((name) => stillMissing.has(name) && !quotedNamed.has(name)),
  };
}

/** Code points of a caller-supplied name a notice quotes; a longer name is cut and ends in `…`. */
const QUOTED_NAME_MAX = 120;

/**
 * Quote a caller-supplied section-name list for a notice, each name shortened to its first
 * {@link QUOTED_NAME_MAX} code points so notices stay short. The names are otherwise raw: the
 * notice is structuredContent's value too, and the tool's `enrichmentTrailer` escapes it for
 * content[].
 */
function quoteNames(names: readonly string[]): string {
  const shorten = (name: string): string => {
    let count = 0;
    let end = 0;
    for (const char of name) {
      if (count === QUOTED_NAME_MAX) return `${name.slice(0, end)}…`;
      count++;
      end += char.length;
    }
    return name;
  };
  return names.map((name) => `"${shorten(name)}"`).join(', ');
}

/**
 * Quote roster entry names for a notice, whole: each is a name the caller copies into
 * `sections:[…]`, so a shortened one would select nothing — and a heading roster's names run
 * past {@link QUOTED_NAME_MAX}. They come from the document, and the trailer escapes them as it
 * does every notice.
 */
function quoteEntries(names: readonly string[]): string {
  return names.map((name) => `"${name}"`).join(', ');
}

/**
 * The notice for names that selected a quoted heading's passage: each name, the entry quoting
 * it, where the passage ends, and where to read it in context. A document has a roster for
 * every pick or for none.
 */
function quotedPassageNotice(picks: readonly QuotedPick[]): string {
  const one = picks.length === 1;
  const list = picks
    .map(({ name, within }) =>
      within === undefined
        ? quoteNames([name])
        : `${quoteNames([name])} (in ${quoteEntries([within])})`,
    )
    .join(', ');
  const headings = `${one ? 'a heading' : 'headings'} inside quoted replacement text`;
  const passage = `so ${one ? 'it returns' : 'each returns'} its quoted passage — from the heading to the next heading or the close of the quotation.`;
  return picks[0]?.within === undefined
    ? `${list}: ${headings} in a document with no outline entries, ${passage} Re-call without sections:[…] for the whole document.`
    : `${list}: ${headings}, not ${one ? 'an entry' : 'entries'} of this document’s outline, ${passage} Select the entry in parentheses for the text around ${one ? 'it' : 'each'}.`;
}

/**
 * The notice for names 0.6.2's outline listed that this one does not: each name, the entries
 * now holding its passage, and that it returns the passage it selected then. Where a name
 * carries a ` (n)` suffix the notice adds that it numbered a repeated heading, since Austrian
 * citation reads `§ 1 (2)` as § 1 Abs. 2. A document has a roster for every pick or for none.
 */
function formerNameNotice(picks: readonly FormerPick[]): string {
  const one = picks.length === 1;
  const list = picks
    .map(({ name, entries }) =>
      entries.length === 0
        ? quoteNames([name])
        : `${quoteNames([name])} (now in ${quoteEntries(entries)})`,
    )
    .join(', ');
  const listed = one
    ? 'a name an earlier outline of this document listed'
    : 'names an earlier outline of this document listed';
  const passage = `so ${one ? 'it returns' : 'each returns'} the passage that name selected then.`;
  const numbered = picks.some(({ name }) => / \(\d+\)$/u.test(name))
    ? ' A (n) suffix in an earlier outline numbered a repeated heading, never an Absatz.'
    : '';
  const held = picks.length === 1 && picks[0]?.entries.length === 1 ? 'entry' : 'entries';
  return picks[0]?.entries.length === 0
    ? `${list}: ${listed}, in a document with no outline entries now, ${passage} Re-call without sections:[…] for the whole document.${numbered}`
    : `${list}: ${listed}, not ${one ? 'an entry' : 'entries'} of this one, ${passage} Select the ${held} in parentheses for the text around ${one ? 'it' : 'each'}.${numbered}`;
}

/**
 * The notice for names that matched an unsplit parent of an oversized §/Artikel/Anlage section:
 * each parent name, the sub-entries it expanded into, and that it returns the full unsplit
 * section.
 */
function splitParentNotice(picks: readonly SplitPick[]): string {
  const one = picks.length === 1;
  const list = picks
    .map(({ name, entries }) => `${quoteNames([name])} (split into ${quoteEntries(entries)})`)
    .join(', ');
  return `${list}: ${one ? 'a section' : 'sections'} over the ${OUTLINE_BUDGET_BYTES}-byte budget, split in this document’s outline, so ${one ? 'it returns' : 'each returns'} the full unsplit section. Select individual sub-entries in parentheses for smaller pieces.`;
}

/**
 * Apply the outline-on-overflow contract to rendered document text: whole under the byte
 * budget (or with fewer than two addressable entries), else an outline of `roster`. The
 * caller passes the roster it already resolved through {@link addressableSections}, so the
 * outline it advertises and the wording of its notice describe the same entries; the `notice`
 * builder is caller-specific (each points at its own re-call).
 *
 * For a section roster, top-level sections are ranked largest-first by whole-section byte size
 * while each split section's sub-entries stay grouped together in document order. A heading or
 * window roster is a reading sequence — notes follow the order of the items they explain, and an
 * entry's parts follow each other — so document order is restored for it here.
 */
export function outlineDocument(
  text: string,
  roster: readonly DocumentSection[],
  notice: (sections: SectionMeta[]) => string,
): OutlineResult<{ text: string }> {
  let ordered: SectionMeta[] | undefined;
  const decision = outlineOnOverflow(
    { text },
    {
      budget: OUTLINE_BUDGET_BYTES,
      extract: () => roster.map(({ name, bytes }) => ({ name, bytes })),
      notice: (rawSections) => {
        if (roster[0]?.kind === 'section') {
          ordered = orderSectionOutline(roster);
          return notice(ordered);
        }
        return notice(rawSections);
      },
    },
  );
  if (decision.kind === 'full') return decision;
  if (ordered !== undefined) return { ...decision, sections: ordered };
  const order = new Map(roster.map((entry, i) => [entry.name, i] as const));
  return {
    ...decision,
    sections: [...decision.sections].sort(
      (a, b) => (order.get(a.name) ?? 0) - (order.get(b.name) ?? 0),
    ),
  };
}

/** Name the first three sections of an outline, quoted, as examples for a re-call notice. */
export function exampleSectionNames(sections: readonly SectionMeta[]): string {
  return quoteEntries(sections.slice(0, 3).map((section) => section.name));
}

/**
 * How a roster of a document's own headings ({@link headingRoster}) is laid out, for a notice:
 * its entry count and order, and, where an entry was over the budget, how it was cut.
 */
export function headingRosterLayout(roster: readonly DocumentSection[]): string {
  const parts = roster.some((entry) => PART_NAME.test(entry.name))
    ? `; an entry over the ${OUTLINE_BUDGET_BYTES}-byte budget is cut at line breaks into parts named "<heading> (Part n of N)", which can open mid-sentence`
    : '';
  return `${roster.length} entries for its own headings, in document order${parts}`;
}

/**
 * Disclosure appended to a section-outline or selector-miss notice when any §/Artikel/Anlage
 * section over {@link OUTLINE_BUDGET_BYTES} was expanded into inner-heading sub-entries or
 * `(Part n of N)` byte windows. Empty when no section was split, leaving under-budget notices
 * untouched.
 */
export function sectionSplitDisclosure(sections: readonly Pick<SectionMeta, 'name'>[]): string {
  let hasSubHeadings = false;
  let hasParts = false;
  for (const { name } of sections) {
    if (!hasSubHeadings && name.includes(SUB_SECTION_SEP)) hasSubHeadings = true;
    if (!hasParts && PART_NAME.test(name)) hasParts = true;
    if (hasSubHeadings && hasParts) break;
  }
  if (hasSubHeadings && hasParts) {
    return ` Sections over the ${OUTLINE_BUDGET_BYTES}-byte budget are split by their own headings ("<section> — <heading>") in document order within each section, with any entry still over the budget cut at line breaks into "(Part n of N)" parts (which can open mid-sentence).`;
  }
  if (hasSubHeadings) {
    return ` Sections over the ${OUTLINE_BUDGET_BYTES}-byte budget are split by their own headings ("<section> — <heading>") in document order within each section.`;
  }
  if (hasParts) {
    return ` Sections over the ${OUTLINE_BUDGET_BYTES}-byte budget are cut at line breaks into "<section> (Part n of N)" parts in document order within each section, which can open mid-sentence.`;
  }
  return '';
}

/**
 * Render an outline — the roster the agent picks from — to markdown. Shared by the tool's
 * `format()` (as a content block) and the resource (as its body), so both client surfaces
 * list identical entries. A roster is of one kind ({@link addressableSections} never mixes
 * them), and the heading names windows apart from the rest, since this surface carries only
 * names and byte sizes: windows are a reading sequence listed in document order; sections a
 * menu listed largest first; a document's own headings, listed in document order, read as
 * sections here, and the notice beside the outline states their order. Each name is a code span
 * sized past its longest backtick run, since a heading's text is a name. Deliberately says
 * nothing about *why* the outline was returned: the tool emits one both on a byte overflow and
 * on an unmatched `sections` selector, and the accompanying notice is what separates the two.
 */
export function renderOutlineSections(sections: readonly SectionMeta[]): string {
  return [
    WINDOW_NAME.test(sections[0]?.name ?? '')
      ? `**${sections.length} windows** (retrieve by name, in this order):`
      : `**${sections.length} sections** (retrieve by name):`,
    ...sections.map(
      (section) => `- ${markdown().inlineCode(section.name).build()} — ${section.bytes} bytes`,
    ),
  ].join('\n');
}

/**
 * `text` as content[] carries it: markdown converted from html passes through as is; raw
 * html/xml and text extracted from a PDF, which is plain text, are fenced.
 */
export function fencedText(
  text: string,
  format: DocumentFormat,
  textSource: TextSource | undefined,
): string {
  if (format !== 'markdown') return markdown().codeBlock(text, format).build();
  return textSource === 'pdf' ? markdown().codeBlock(text, 'text').build() : text;
}

/**
 * Resolve, construct URLs for, and (for text formats on text-bearing applications) fetch
 * and convert one RIS document. Throws framework errors (`validationError` for an unknown
 * application or unsafe document number; `notFound`/`serviceUnavailable`/`timeout` from the
 * content fetch) — callers map these onto their own typed contract.
 *
 * `contentName` addresses a companion document inside the same folder instead of the main
 * rendition; the requested `format` still selects the rendition, exactly as it does for a
 * main document.
 *
 * `markdown` reads a PDF's text where the PDF is the document's only readable rendition: on a
 * PDF-only or authentic-PDF-only application, for a companion whose html rendition 404s, and
 * for an html rendition that converts to image references alone (see
 * {@link RenditionMarkdown}) — a PDF with no text there keeps the image references, with a
 * notice saying why. Everything that reads a PDF runs on one
 * {@link PDF_TEXT_BUDGET_MS} counted from here. A full-text document's html 404 stays a 404 —
 * a wrong number, never a cue to read its PDF.
 */
export async function renderDocument(
  applicationCode: string,
  documentNumber: string,
  format: DocumentFormat,
  ctx: Context,
  contentName?: string,
): Promise<DocumentRendition> {
  const deadlineAt = Date.now() + PDF_TEXT_BUDGET_MS;
  const app = APPLICATION_BY_CODE.get(applicationCode);
  if (!app) {
    throw validationError(`Unknown RIS application "${applicationCode}".`, {
      application: applicationCode,
      valid: [...APPLICATION_BY_CODE.keys()],
    });
  }
  const service = getRisService();
  const urls = buildRenditionUrls(service, app, documentNumber, contentName);
  const base = {
    application: app.code,
    bindingStatus: app.binding,
    contentUrls: urls.contentUrls,
    documentNumber,
    format,
    ...(urls.authenticPdfUrl !== undefined && { authenticPdfUrl: urls.authenticPdfUrl }),
  } satisfies DocumentRendition;

  // A metadata-only application has no rendition URLs at all, whatever the format.
  if (app.formats === 'none') {
    return { ...base, unavailableNotice: formatUnavailableNotice(app, format, urls) };
  }
  // urls_only on a full / authentic-PDF-only / PDF-only application — URLs already in base.
  if (format === 'urls_only') return base;
  // A PDF is the application's only rendition: markdown reads its text, html and xml have none.
  if (app.formats !== 'full') {
    const unavailable = formatUnavailableNotice(app, format, urls);
    if (format !== 'markdown') return { ...base, unavailableNotice: unavailable };
    const pdf = service.buildDocumentContentUrl(app.code, documentNumber, 'pdf');
    const signed = app.formats === 'authentic_pdf_only' ? authenticPdfFrom(pdf) : undefined;
    return await pdfRendition(
      base,
      {
        provenance:
          signed !== undefined
            ? `Text extracted from the signed authentic PDF at authentic_pdf_url (${signed}), the only rendition ${app.code} publishes — that PDF is the legally binding artifact, so cite it, not this text. ${PDF_TEXT_CAVEAT}`
            : `Text extracted from the PDF at content_urls.pdf (${pdf}), the only rendition ${app.code} publishes. ${PDF_TEXT_CAVEAT}`,
        unavailable,
        url: signed ?? pdf,
      },
      deadlineAt,
      ctx,
    );
  }

  const fetchFormat: RisContentFormat = format === 'xml' ? 'xml' : 'html';
  const url = service.buildDocumentContentUrl(app.code, documentNumber, fetchFormat, contentName);
  let fetched: RisDocumentContent;
  try {
    fetched = await service.fetchDocumentContent(url, ctx);
  } catch (error) {
    if (
      format !== 'markdown' ||
      contentName === undefined ||
      !(error instanceof McpError) ||
      error.code !== JsonRpcErrorCode.NotFound
    ) {
      throw error;
    }
    const pdf = service.buildDocumentContentUrl(app.code, documentNumber, 'pdf', contentName);
    return await pdfRendition(
      base,
      {
        provenance: `This companion document has no html rendition, so its text was extracted from the PDF at content_urls.pdf (${pdf}). ${PDF_TEXT_CAVEAT}`,
        unavailable: `This companion document has no html rendition — RIS files it as a PDF only. Fetch the PDF from content_urls.pdf (${pdf}).`,
        url: pdf,
      },
      deadlineAt,
      ctx,
    );
  }
  if (format !== 'markdown') return withText(base, fetched.text, ctx);
  const { markdown: converted, pageImages } = toMarkdown(fetched.text, fetched.url);
  let provenanceNotice: string | undefined;
  if (pageImages !== undefined) {
    // RIS filed the document's pages as pictures, so whatever text it has is in its PDF.
    const pdf = service.buildDocumentContentUrl(app.code, documentNumber, 'pdf', contentName);
    const images = `${pageImages} page image${pageImages === 1 ? '' : 's'}`;
    // The html rendition exists, so a PDF that 404s says nothing about the document: keep the
    // images, as for a PDF with no text, rather than reporting the document missing.
    const outcome = await readPdfText(pdf, deadlineAt, ctx).catch((error: unknown) => {
      if (error instanceof McpError && error.code === JsonRpcErrorCode.NotFound) {
        return { kind: 'unavailable', reason: 'no PDF is published at that URL' } as const;
      }
      throw error;
    });
    if (outcome.kind === 'text') {
      return withText(base, outcome.text, ctx, {
        provenanceNotice: `This document’s html rendition carries only ${images} and no text, so its text was extracted from the PDF at content_urls.pdf (${pdf}). ${PDF_TEXT_CAVEAT}`,
        textSource: 'pdf',
      });
    }
    provenanceNotice = `This document’s html rendition carries only ${images} and no extractable text, so the image URLs are returned in its place. Its text could not be extracted from the PDF at content_urls.pdf (${pdf}) either: ${outcome.reason}.`;
  }
  return withText(base, converted, ctx, {
    textSource: 'html',
    ...(provenanceNotice !== undefined && { provenanceNotice }),
  });
}

const ContentUrlsSchema = z
  .object({
    xml: z.string().optional().describe('XML rendition URL (RIS Nutzdaten schema).'),
    html: z.string().optional().describe('HTML rendition URL.'),
    pdf: z.string().optional().describe('PDF rendition URL.'),
    rtf: z.string().optional().describe('RTF rendition URL.'),
  })
  .describe(
    'Constructed rendition URLs. Empty for authentic-PDF-only (Bvb/GrA/KmGer) and metadata-only (BgblAlt) applications — see authentic_pdf_url and the notice. For a companion document (a draft’s Erläuterungen, Textgegenüberstellung, WFA, cover letter, or annex) these are the companion’s own XML/HTML/PDF, not the parent document’s — constructed rather than read back from RIS, so for the roughly one companion in eight that RIS files as a PDF only, xml and html return 404 and pdf is the one that resolves.',
  );

export const risGetDocument = tool('ris_get_document', {
  title: 'Get RIS Document',
  description:
    'Fetch one RIS document’s full text or its rendition URLs, with explicit binding status and the amtssigniert authentic PDF surfaced wherever it exists. Address the document exactly one of two ways: document_number (copy verbatim from a ris_search_* or ris_lookup_citation result, including application unless the number identifies it unambiguously), or a document_url — a record’s own document_url or eli (an ELI or Dokument.wxe web view, read for the document it names without fetching the link), one of its content_urls, or, for a draft’s companion documents (Erläuterungen, Textgegenüberstellung, WFA, cover letter, annexes), a ris_search_drafts record’s materials[].url, which is the only route to them. format: markdown (default — the HTML rendition converted to markdown, or the PDF’s extracted text where a PDF is the only rendition), html (raw HTML rendition), xml (the RIS Nutzdaten XML), or urls_only (no fetch — every rendition URL, including the Authentisch PDF). Format availability varies by application and the tool degrades explicitly, never silently: consolidated law, gazettes, case law, drafts, and most sectoral collections carry full text; district and municipal promulgations and court rules (Bvb, GrA, KmGer) publish only the signed authentic PDF; party-transparency decisions and council minutes (Upts, Mrp) are PDF-only; the 1848–1940 imperial gazettes (BgblAlt) are metadata-only. Where a PDF is the only rendition — those PDF-only and authentic-PDF-only applications, and a draft companion filed with no html twin — markdown returns the text extracted from it (text_source: pdf, a "--- Page N of M ---" line before each page, a notice naming the PDF); for an authentic application the signed PDF stays the binding artifact to cite. html and xml there, every format on BgblAlt, and a PDF whose text cannot be extracted (a scan with no text layer — no OCR is performed — or an oversized, unreadable, or unreachable file) return a format_unavailable notice with the usable URL, not an error. Every result carries binding_status; only authentic (amtssigniert) publications are legally binding. This tool returns content, not fresh metadata — the metadata rides the search/lookup step that produced the document number. When the markdown text overflows the 40,000-byte budget the tool returns an outline (kind: outline) instead of truncating: the document’s §/Artikel/Anlage sections, with text before the first as a Präambel, where that makes at least two entries, top-level sections listed largest first — with any section over the 40,000-byte budget split by its own unquoted inner headings into "<section> — <heading>" sub-entries (grouped in document order within the section, any sub-entry still over the budget cut into "(Part n of N)" parts) or directly into "<section> (Part n of N)" byte windows when it carries fewer than two unquoted inner headings; otherwise its own headings in document order — a draft’s Erläuterungen by its notes (Zu Z 10 (§ 14 Abs. 3 EU-JZG)), a decision by Spruch and Begründung — with an entry over the budget cut into parts named "<heading> (Part 1 of 2)"; and where it has fewer than two headings, contiguous byte windows named Part 1 of N … Part N of N covering the whole text, in document order. Re-call with sections:[…] naming outline entries to retrieve just those; a name matching nothing returns the outline again with a notice rather than the whole document. Windows and parts are cut at line breaks, not at sentence or § boundaries, so one can open mid-sentence — read them in order and pull the neighbour when a passage straddles a cut. Raw html and xml renditions are never sliced: at or under the 40,000-byte budget they return whole; over it the result is kind: link — no text, truncated: true, the full byte_size, and content_urls, whose html or xml entry fetches the whole artifact in one GET. Every HTML rendition opens with a 40–70 KB stylesheet, so html practically always returns kind: link — read with markdown, parse with xml, and fetch content_urls.html for the authentic markup. Markdown drops the screen-reader expansions RIS ships alongside each abbreviated citation, keeping the visible citation form, and prints each Absatz, Ziffer, and litera under its own statutory label — (1a), 2., b) — with no generated list number in front; raw html/xml renditions are returned exactly as published.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    document_number: z
      .string()
      .optional()
      .describe(
        'Technical RIS document number (Technisch.ID), e.g. NOR40262691, JJT_…, BGBLA_2026_II_171. Copy verbatim, preserving case. A recognized number identifies its application locally without checking existence. Mutually exclusive with document_url.',
      ),
    application: foldCodeCase(z.enum(APPLICATION_CODES).optional(), {
      definition: 'ris_get_document',
      field: 'application',
    }).describe(
      'RIS application for document_number (e.g. BrKons, Dsk, BgblAuth). An explicit code always wins. Required only if the number alone does not identify the application. Copy application (court for case law) from the same result. Codes and coverage: ris_list_reference topic applications.',
    ),
    document_url: z
      .string()
      .optional()
      .describe(
        'A link to one RIS document, passed exactly as a result returned it — the alternative to document_number. A full stop or other mark closing the sentence it was copied from is dropped. Accepted: a record’s own document_url or eli — an ELI or a Dokument.wxe web view on ris.bka.gv.at, www.ris.bka.gv.at, or ogd.ris.bka.gv.at, over https or http, read for the application and document number it names, so nothing is fetched from the link and the result is the document_number + application call’s; or a /Dokumente/… rendition URL on https://www.ris.bka.gv.at or https://ogd.ris.bka.gv.at from a result’s content_urls. Other RIS web views (GeltendeFassung, JudikaturEntscheidung, JudikaturRechtssaetze, VwghRechtssatzkette, VergEntscheidung) name a whole law or several documents and are rejected. Also the only way to read a draft’s companion documents: pass a ris_search_drafts record’s materials[].url (the Erläuterungen, Textgegenüberstellung, WFA, cover letter, or annex), whose filenames are opaque and per-record and so cannot be reached through document_number. Every companion filename RIS publishes is accepted, whichever shape it carries. The URL’s own extension is only checked against the rendition extensions RIS uses and is then discarded — format selects which rendition is returned, for a companion exactly as for a main document. A filename that is neither this document’s own rendition nor one of its companions is rejected; companion filenames cannot be composed by hand, so copy one verbatim.',
      ),
    format: z
      .enum(['markdown', 'html', 'xml', 'urls_only'])
      .default('markdown')
      .describe(
        'markdown (default) reads HTML or extracts text from a PDF-only document. Superscripts use ^ and subscripts use _ (braces delimit ambiguous runs). A raised dot reads ·. Merged rows repeat their value and ← marks a column covered by the cell to its left. html (raw HTML rendition), xml (RIS Nutzdaten schema), or urls_only (no fetch — all rendition URLs incl. the authentic PDF). html and xml over 40,000 bytes return kind: link with no text — nearly every html rendition does, since each carries a 40–70 KB stylesheet — so fetch content_urls.html or content_urls.xml for the whole artifact.',
      ),
    sections: z
      .array(z.string())
      .optional()
      .describe(
        'Entry names to retrieve, each copied verbatim from a prior outline response (kind: outline) — §/Artikel/Anlage section names (including split sub-entries "<section> — <heading>" or "<section> (Part n of N)"), a document’s own heading names (a part of one ends " (Part 1 of 2)"), or window names of the form "Part 2 of 6". Omit for the full document, which returns an outline instead when the markdown overflows the 40,000-byte budget. A name that matches no entry is never silently ignored: an unsplit parent name of an oversized section (e.g. "Anlage" or "Artikel 1") returns the full unsplit section with a notice naming its sub-entries; one an earlier outline of the document listed (a "§ 1 (2)" before a translation’s German and English headings shared one entry, a "Part 2 of 3" window before the document was outlined by its own headings) returns the passage it returned then, with a notice naming the entries now holding it; one naming a heading inside quoted replacement text (an amending act’s „…“ wording, which stays inside the entry quoting it) returns that heading’s passage with a notice naming the entry; otherwise a total miss returns the outline (kind: outline) with a notice, a partial miss returns the matched entries with a notice naming others to pick from. Applies to markdown only. html and xml are never sliced — the selector is ignored with a notice, and they return whole under the 40,000-byte budget and as kind: link over it; urls_only carries no text to select from.',
      ),
  }),
  output: z.object({
    text: z
      .string()
      .optional()
      .describe(
        'The document text in the requested format. Markdown writes every image as an absolute URL on the content host. For markdown on a document whose only rendition is a PDF, or whose html rendition carries only page images, the text extracted from that PDF, a "--- Page N of M ---" line before each page (text_source: pdf); where that PDF has no text, the page images instead (text_source: html, the notice says so). Absent for urls_only, when no text could be returned (see the notice), for an outline (kind: outline), and for an html or xml rendition over the 40,000-byte budget (kind: link).',
      ),
    text_source: z
      .enum(TEXT_SOURCES)
      .optional()
      .describe(
        'Where the markdown text (or the outline it was cut from) came from: html — converted from the HTML rendition; pdf — extracted from the PDF, the document’s only readable rendition, so line breaks, tables, and footnotes may be out of order (the notice names the PDF). Present on every markdown result that carries text or sections.',
      ),
    format: z
      .enum(['markdown', 'html', 'xml', 'urls_only'])
      .describe('The format served — echoes the requested format.'),
    byte_size: z
      .number()
      .optional()
      .describe(
        'Full UTF-8 byte size of the document text. Present when text was fetched — for an overflowed document (kind: outline) or an over-budget html/xml rendition (kind: link) this reports the full text’s size, not the returned payload’s.',
      ),
    truncated: z
      .boolean()
      .optional()
      .describe(
        'Present and true when the full text isn’t inline. kind: outline — the markdown overflowed the byte budget or a sections:[…] selector matched nothing (the notice names which); retrieve entries via the sections input. kind: link — an html or xml rendition overflowed the budget; fetch content_urls.html or content_urls.xml for the whole artifact, or re-call with format: markdown.',
      ),
    kind: z
      .enum(['full', 'outline', 'link'])
      .describe(
        'full — the complete response (document text, selected entries, or rendition URLs). outline — sections lists the retrievable entries instead of the text, either because the markdown overflowed the byte budget or because a sections:[…] selector matched nothing; re-call with sections:[…] naming entries from it. link — an html or xml rendition over the 40,000-byte budget: no text, only byte_size and content_urls, whose entry for the requested format fetches the whole artifact in one GET; re-call with format: markdown to read it.',
      ),
    sections: z
      .array(
        OUTLINE_VARIANT.shape.sections.element.describe(
          'A retrievable entry — a §/Artikel/Anlage section (or a split sub-entry "<section> — <heading>" / "<section> (Part n of N)"), one of the document’s own headings or a part of one, or a Part n of N byte window — with its UTF-8 byte size.',
        ),
      )
      .optional()
      .describe(
        'Present when kind = outline: the document’s addressable entries, each with its UTF-8 byte size — §/Artikel/Anlage sections with top-level sections listed largest first by whole-section size, any section over the 40,000-byte budget split into "<section> — <heading>" sub-entries (or "<section> (Part n of N)" byte windows) grouped in document order within its section; where the markdown is not divided into such sections, its own headings in document order, an entry over the budget split into "<heading> (Part n of N)" parts; where it has fewer than two headings, Part n of N byte windows in document order, summing to byte_size. A translation’s German and English headings for one provision are one section holding both languages; a section name repeated further down the document carries [2], [3] (never an Absatz number). Copy names into the sections input verbatim to retrieve them; naming several in one call returns their text concatenated in document order, with nothing inserted between them.',
      ),
    binding_status: z
      .enum(BINDING_STATUSES)
      .describe(
        'Legal binding status: authentic (amtssigniert, legally binding), consolidated_informational (consolidated view — not binding), historical_record (superseded/pre-e-Recht promulgation), decision (court/tribunal ruling), preparatory (draft/bill/minutes), administrative_directive (binds the administration, not citizens), or translation (unofficial English).',
      ),
    content_urls: ContentUrlsSchema,
    authentic_pdf_url: z
      .string()
      .optional()
      .describe(
        'The amtssigniert authentic PDF (.pdfsig, Authentisch DataType) — the legally binding artifact — where the application publishes one.',
      ),
    document_number: z.string().describe('Technical RIS document number (echoed).'),
    application: z.string().describe('RIS application the document belongs to (echoed).'),
  }),
  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Present when the text was extracted from a PDF (names the PDF and what extraction loses, ahead of any other notice below), when an html rendition carries only page images and its PDF has no extractable text (gives the image count, names content_urls.pdf and why, ahead of any other notice below), when the requested text format is unavailable or a PDF’s text could not be extracted (names why and the usable URL, and that a sections:[…] selector was ignored), when the document overflowed to an outline (names what its entries are, their order, any over-budget section splits or part cuts, and how to retrieve them), when an html or xml rendition overflowed to a link (names content_urls.<format> and format: markdown), when a sections:[…] entry matched no section or was ignored (names the unmatched entries), or when one selected an unsplit parent of an oversized section, the passage of a name an earlier outline listed, or a heading inside quoted replacement text (names the entries holding it).',
      ),
  },
  // Notices quote caller text — unmatched sections:[…] names and URLs carrying the
  // document_number — so content[] escapes them to read back what structuredContent holds.
  enrichmentTrailer: { notice: escapedNoticeTrailer },
  errors: [
    {
      reason: 'invalid_addressing',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Neither or both addressing modes were provided, a bare document_number does not identify one application, or the address is malformed. Checked locally before any fetch.',
      recovery:
        'Copy document_number and application (court for case law) from one result, or pass its document_url, eli, or one of its content_urls as document_url instead.',
    },
    {
      reason: 'unsupported_url',
      code: JsonRpcErrorCode.ValidationError,
      when: 'document_url is an ELI or Dokument.wxe web view in a shape that names no one document (a work-level or unknown ELI layout, an Abfrage naming no application, a missing or repeated Dokumentnummer, a port other than the default or a scheme other than https or http), or a URL that fails the origin + /Dokumente/ path-prefix allowlist (exactly https://www.ris.bka.gv.at and https://ogd.ris.bka.gv.at), whose path segment is not a recognized RIS application, or whose trailing filename addresses neither the document’s own rendition nor one of its companion documents — thrown locally, nothing fetched.',
      recovery:
        'Pass a record’s document_url or eli, an entry of its content_urls, or a ris_search_drafts record’s materials[].url verbatim, or switch to document_number + application. Other RIS web views (GeltendeFassung, JudikaturEntscheidung, and the like) name a whole law or several documents and are not read.',
    },
    {
      reason: 'document_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The constructed or passed content URL returned 404.',
      recovery:
        'The document_number/application pairing didn’t resolve — copy both verbatim from a fresh search result, or resolve the citation with ris_lookup_citation. Document numbers are application-specific.',
    },
    {
      reason: 'access_denied',
      code: JsonRpcErrorCode.Forbidden,
      when: 'RIS refused access (HTTP 403).',
      retryable: false,
      recovery: 'RIS refused access. Ask the operator to check access before retrying.',
      thrownBy: 'service',
    },
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: 'RIS throttled the request (HTTP 429).',
      retryable: true,
      recovery:
        'Wait before retrying with fewer concurrent requests. Honor Retry-After when supplied.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_error',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The RIS content host was unreachable or returned a server error. A PDF read for its text degrades to the format_unavailable notice instead.',
      retryable: true,
      recovery:
        'The RIS content host is temporarily unavailable — retry the fetch after a short delay.',
    },
    {
      reason: 'content_host_blocked',
      code: JsonRpcErrorCode.ConfigurationError,
      when: 'The configured RIS content host answered with a bot-check page ("Security Check") instead of the document — it refuses automated clients, so every read through it fails the same way. A PDF read for its text degrades to the format_unavailable notice instead.',
      retryable: false,
      recovery:
        'Retrying will not help: the RIS content host this server is configured with answers automated clients with a bot-check page. Re-call with format: urls_only for the rendition URLs without a fetch, and report it to the server operator: RIS_CONTENT_BASE_URL should be https://ogd.ris.bka.gv.at (the default), the host that serves RIS documents to automated clients; if it already is, that host is challenging the server’s network address.',
    },
    {
      reason: 'upstream_timeout',
      code: JsonRpcErrorCode.Timeout,
      when: 'The content host did not return the rendition within the fetch deadline — typically a cold render, which it performs on first request before caching the result. A PDF read for its text degrades to the format_unavailable notice instead.',
      retryable: true,
      recovery:
        'Retry the identical call once or twice — the host renders a document on first request and caches it, so a later fetch often returns instantly. If it keeps timing out, check document_number against a fresh search result (a wrong number renders a slow 404 that looks identical), then re-call with format: urls_only and fetch content_urls yourself, without this deadline.',
    },
  ],

  async handler(input, ctx) {
    const documentNumber = meaningful(input.document_number);
    // A link copied out of a sentence carries the mark that closes it (#147); no RIS link ends in one.
    const documentUrl = meaningful(dropClosingMarks(input.document_url ?? ''));
    const { application, format } = input;

    const failAddressing = (message: string) => ctx.fail('invalid_addressing', message);

    let resolvedApplication: string;
    let resolvedDocumentNumber: string;
    let resolvedContentName: string | undefined;
    if (documentUrl !== undefined) {
      if (documentNumber !== undefined || application !== undefined) {
        throw failAddressing(
          'Provide document_url or document_number (with optional application), not both addressing modes.',
        );
      }
      // A record's document_url or eli names one document by its application and number, read
      // without fetching the link; every other URL is a /Dokumente/ rendition URL or refused.
      const link = readDocumentLink(documentUrl);
      if (link !== null && 'error' in link) {
        throw ctx.fail('unsupported_url', `document_url is not readable — ${link.error}`);
      }
      const parsed = link ?? parseDocumentUrl(documentUrl, getServerConfig().contentBaseUrl);
      if ('error' in parsed) {
        throw ctx.fail('unsupported_url', `document_url is not fetchable — ${parsed.error}.`);
      }
      resolvedApplication = parsed.application;
      resolvedDocumentNumber = parsed.documentNumber;
      resolvedContentName = 'contentName' in parsed ? parsed.contentName : undefined;
    } else {
      if (documentNumber === undefined) {
        throw failAddressing(
          'Provide document_number together with application if known, or a document_url instead.',
        );
      }
      const code = application ?? inferDocumentApplication(documentNumber);
      if (code === undefined) {
        throw failAddressing(
          'Cannot infer one application from document_number. Check the case-sensitive technical ID and supply application.',
        );
      }
      resolvedApplication = code;
      resolvedDocumentNumber = documentNumber;
    }

    // Map framework errors from resolution/fetch onto this tool's declared contract.
    const rendition = await renderDocument(
      resolvedApplication,
      resolvedDocumentNumber,
      format,
      ctx,
      resolvedContentName,
    ).catch((err: unknown) => {
      if (err instanceof McpError) {
        if (err.data?.reason === 'content_host_blocked') {
          throw ctx.fail('content_host_blocked', err.message);
        }
        if (err.code === JsonRpcErrorCode.ValidationError) {
          throw ctx.fail('invalid_addressing', err.message);
        }
        if (err.code === JsonRpcErrorCode.NotFound) {
          // The contract's recovery is written for the document_number + application mode.
          // A companion was addressed by a URL, and its likeliest 404 is a rendition RIS
          // never filed rather than a mistyped identifier — one companion in eight is filed
          // as PDF (or PDF and RTF) with no html or xml twin to render, nearly all of them
          // review-draft covering letters, and RIS 404s a rendition it does not list.
          // markdown has already fallen back to that PDF, so its 404 means both are gone.
          throw ctx.fail(
            'document_not_found',
            err.message,
            resolvedContentName === undefined
              ? undefined
              : {
                  recovery: {
                    hint:
                      format === 'markdown'
                        ? `Neither this companion document's html rendition nor its PDF exists, so the URL itself is stale — take a fresh one from a ris_search_drafts record's materials.`
                        : `This companion document has no ${format} rendition — about one in eight is filed as a PDF with no text rendition at all, and RIS returns 404 for a rendition it does not publish. Re-call with format: markdown, which reads the text of a companion's PDF when it has no html rendition. If that 404s too, the URL itself is stale — take a fresh one from a ris_search_drafts record's materials.`,
                  },
                },
          );
        }
        if (err.code === JsonRpcErrorCode.ServiceUnavailable) {
          throw ctx.fail('upstream_error', err.message, unretryableUpstreamData(err));
        }
        // Its own reason, not a widened upstream_error guard: `ctx.fail` resolves the code
        // from the contract entry, so folding a deadline into upstream_error would report
        // -32000 for it — and the two want different recovery (degraded host vs. cold render).
        if (err.code === JsonRpcErrorCode.Timeout) {
          throw ctx.fail('upstream_timeout', err.message);
        }
        throw failAccessError(err, ctx);
      }
      throw err;
    });

    const base = {
      application: rendition.application,
      binding_status: rendition.bindingStatus,
      content_urls: rendition.contentUrls,
      document_number: rendition.documentNumber,
      format: rendition.format,
      ...(rendition.authenticPdfUrl !== undefined && {
        authentic_pdf_url: rendition.authenticPdfUrl,
      }),
      ...(rendition.textSource !== undefined && { text_source: rendition.textSource }),
    };
    const requestedSections = input.sections?.filter((name) => name.trim() !== '') ?? [];

    // No text payload — format_unavailable (with its notice) or urls_only. Complete either way.
    if (rendition.text === undefined) {
      if (rendition.unavailableNotice !== undefined) {
        ctx.enrich.notice(
          joinNotices(
            requestedSections.length > 0
              ? `sections:[…] was ignored — no text was returned to select from, so ${quoteNames([...new Set(requestedSections)])} could not be resolved.`
              : undefined,
            rendition.unavailableNotice,
          ),
        );
      }
      return { ...base, kind: 'full' as const };
    }

    // Text extracted from a PDF says so on every result built from it. `notice` is last-wins,
    // so every later notice goes through `notify`, which keeps the provenance ahead of it.
    if (rendition.provenanceNotice !== undefined) ctx.enrich.notice(rendition.provenanceNotice);
    const notify = (notice: string): void => {
      ctx.enrich.notice(joinNotices(rendition.provenanceNotice, notice));
    };
    const { byteSize } = rendition;

    // A raw rendition over the budget. Never sliced — its body is typically one line and a
    // slice is not well-formed — so no text returns on either surface; content_urls fetches
    // the whole artifact in one GET, and markdown is the bounded reading path.
    if (
      (format === 'html' || format === 'xml') &&
      byteSize !== undefined &&
      byteSize > OUTLINE_BUDGET_BYTES
    ) {
      const ignored =
        requestedSections.length > 0
          ? `sections:[…] was ignored — raw html and xml are never sliced, so ${quoteNames([...new Set(requestedSections)])} could not be resolved. `
          : '';
      notify(
        `${ignored}The ${format} rendition is ${byteSize} bytes, over the ${OUTLINE_BUDGET_BYTES}-byte budget for inline text, so no text is returned. Fetch the whole artifact in one GET from content_urls.${format} (${rendition.contentUrls[format]}), or re-call ris_get_document with the same addressing and format: "markdown" for readable text, which outlines a long document into retrievable sections.`,
      );
      return { ...base, kind: 'link' as const, truncated: true, byte_size: byteSize };
    }

    // Selective retrieval — the re-call after an outline. Every outcome is disclosed: a
    // partial match names the entries that were dropped, and a total miss returns the section
    // roster (driven by the no-match, not by the byte budget) so the caller can tell "your
    // names were wrong" from "that section really is that large".
    if (requestedSections.length > 0) {
      const selection = selectDocumentSections(
        rendition.text,
        requestedSections,
        format,
        rendition.textSource,
      );
      // How the roster was built — the kinds want different re-call guidance, and a heading or
      // window roster exists *because* of the byte budget.
      const count = selection.available.length;
      const roster =
        selection.roster === 'section'
          ? `${count} §/Artikel/Anlage sections`
          : `${count} ${selection.roster === 'heading' ? 'entries for its own headings, in document order' : 'contiguous byte windows'}, since it is not divided into §/Artikel/Anlage sections and overflows the ${OUTLINE_BUDGET_BYTES}-byte budget`;
      if (selection.text !== '') {
        const skipped = `${selection.unmatched.length === 1 ? 'was' : 'were'} skipped.`;
        // Names candidates from the roster rather than promising an outline on a re-call
        // without sections:[…] — that re-call only outlines a document over the byte
        // budget, and returns the whole text for every document under it.
        const notice = joinNotices(
          selection.split.length > 0 ? splitParentNotice(selection.split) : undefined,
          selection.quoted.length > 0 ? quotedPassageNotice(selection.quoted) : undefined,
          selection.former.length > 0 ? formerNameNotice(selection.former) : undefined,
          selection.unmatched.length === 0
            ? undefined
            : selection.available.length > 0
              ? `Returned only the matched entries — ${quoteNames(selection.unmatched)} named no entry of this document and ${skipped} This document has ${roster}; copy a name verbatim and re-call ris_get_document with the same addressing — e.g. ${exampleSectionNames(selection.available)}.${selection.roster === 'section' ? sectionSplitDisclosure(selection.available) : ''}`
              : `Returned only the matched passages — ${quoteNames(selection.unmatched)} named no heading of this document and ${skipped}`,
        );
        if (notice !== undefined) notify(notice);
        return {
          ...base,
          kind: 'full' as const,
          text: selection.text,
          byte_size: new TextEncoder().encode(selection.text).length,
        };
      }
      if (selection.available.length > 0) {
        notify(
          selection.roster === 'section'
            ? `sections:[…] matched nothing — ${quoteNames(selection.unmatched)} named no section of this document, so the outline below is a selector mismatch, not a size overflow.${sectionSplitDisclosure(selection.available)} Copy a name verbatim from sections and re-call ris_get_document with the same addressing — e.g. ${exampleSectionNames(selection.available)}.`
            : `sections:[…] matched nothing — ${quoteNames(selection.unmatched)} named no entry of this document. It is addressed as ${roster}. Copy a name verbatim from sections and re-call ris_get_document with the same addressing — e.g. ${exampleSectionNames(selection.available)}.`,
        );
        return {
          ...base,
          kind: 'outline' as const,
          sections: selection.available,
          truncated: true,
          ...(byteSize !== undefined && { byte_size: byteSize }),
        };
      }
      // Nothing to select from and nothing to list — a raw html/xml rendition, or markdown
      // under the budget with no §/Artikel/Anlage headings. Both halves are named: a caller
      // told only about headings would retry the same selector on a larger document of the
      // same shape. Say so, then return the document whole below.
      notify(
        `sections:[…] was ignored — this rendition has no addressable entries, so ${quoteNames(selection.unmatched)} could not be resolved. Raw html and xml are never sliced; markdown carries entries when it has §/Artikel/Anlage headings, or once it overflows the ${OUTLINE_BUDGET_BYTES}-byte budget. The whole document follows.`,
      );
    }

    // Disclosure — whole text under budget (or with nothing addressable), else an outline.
    const addressable = addressableSections(rendition.text, format, rendition.textSource);
    const size = byteSize !== undefined ? ` (${byteSize} bytes)` : '';
    const decision = outlineDocument(rendition.text, addressable, (sections) => {
      const recall =
        'Re-call ris_get_document with the same addressing plus sections:[…] naming entries from the outline';
      switch (addressable[0]?.kind) {
        case 'window':
          return `Document too large to return in full${size}. It carries no §/Artikel/Anlage headings, so the outline lists ${sections.length} contiguous windows covering the whole text — read them in the order they are named, and expect a window to open mid-sentence, since the cuts are line breaks rather than sentence or § boundaries. ${recall} — e.g. ${exampleSectionNames(addressable)}.`;
        case 'heading':
          // The three largest, which `sections` lists first, as for a section roster.
          return `Document too large to return in full${size}. It is not divided into §/Artikel/Anlage sections, so the outline lists ${headingRosterLayout(addressable)}. ${recall} — e.g. ${exampleSectionNames(sections)}.`;
        default:
          return `Document too large to return in full${size}.${sectionSplitDisclosure(sections)} ${recall} — e.g. ${exampleSectionNames(sections)}.`;
      }
    });
    if (decision.kind === 'full') {
      return {
        ...base,
        kind: 'full' as const,
        text: decision.text,
        ...(byteSize !== undefined && { byte_size: byteSize }),
      };
    }
    notify(decision.notice);
    return {
      ...base,
      kind: 'outline' as const,
      sections: decision.sections,
      truncated: true,
      ...(byteSize !== undefined && { byte_size: byteSize }),
    };
  },

  // format() populates content[] — the markdown twin of structuredContent. Every output
  // field renders here; the notice rides the enrichment trailer. The full-text (`text`) and
  // outline (`sections`) arms render on field presence, independently — never branch on
  // `kind` (format-parity walks one sample with every optional field populated at once). A
  // truncated result with no `sections` is the link arm, which has no outline to point at.
  // Raw html/xml is fenced with a fence longer than any backtick run in it, so the markup
  // reaches the client as literal text — never rendered, never able to close the block. The
  // echoed document number is escaped (the input is a free string, `~` and `_` included) and every URL goes
  // through markdownLink; `text` converted from html is Markdown by contract and passes through
  // as is, while text extracted from a PDF is plain text and is fenced like the raw formats.
  format: (result) => {
    const lines = [`## ${escapeMarkdownInline(result.document_number)} (${result.application})`];
    lines.push(
      `**Binding:** ${result.binding_status} | **Format:** ${result.format} | **Kind:** ${result.kind}${result.text_source !== undefined ? ` | **Text source:** ${result.text_source}` : ''}`,
    );
    if (result.byte_size !== undefined) {
      const suffix =
        result.truncated !== true
          ? ''
          : result.sections !== undefined
            ? ' (truncated — retrieve sections from the outline below)'
            : ` (not inline — fetch content_urls.${result.format}, or re-call with format: markdown)`;
      lines.push(`**Size:** ${result.byte_size} bytes${suffix}`);
    }
    if (result.authentic_pdf_url !== undefined) {
      lines.push(
        `**Authentic PDF:** ${markdownLink(result.authentic_pdf_url, result.authentic_pdf_url)}`,
      );
    }
    const urls = renditionLinks(result.content_urls);
    if (urls.length > 0) lines.push(`**Renditions:** ${urls.join(' · ')}`);
    if (result.sections !== undefined) lines.push('', renderOutlineSections(result.sections));
    if (result.text !== undefined) {
      lines.push('', fencedText(result.text, result.format, result.text_source));
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
