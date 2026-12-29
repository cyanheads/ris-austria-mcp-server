/**
 * @fileoverview Shared Zod schemas and error-contract plumbing reused across multiple tool
 * definitions.
 * @module mcp-server/tools/definitions/_shared
 */

import type { TypedFail } from '@cyanheads/mcp-ts-core';
import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError, validationError } from '@cyanheads/mcp-ts-core/errors';
import {
  createCounter,
  escapeMarkdownInline,
  logger,
  markdownLink,
  requestContextService,
} from '@cyanheads/mcp-ts-core/utils';

import { getServerConfig } from '@/config/server-config.js';
import { composeText } from '@/services/ris/compose-text.js';
import { foldStateName } from '@/services/ris/reference/index.js';
import { type RisPageSize, UNRESOLVED_MINISTRY_REASON } from '@/services/ris/request-builder.js';
import type { RisContentFormat } from '@/services/ris/ris-service.js';
import { CANONICAL_ROMAN } from '@/services/ris/sub-provisions.js';

/**
 * Markdown links to the renditions a `content_urls` object carries, in html/pdf/rtf/xml order.
 * The order is spelled out here (not read from `RIS_CONTENT_FORMATS`) so this module needs no
 * runtime import of the service, which tool tests replace with a partial mock.
 */
export function renditionLinks(
  urls: Partial<Record<RisContentFormat, string | undefined>>,
): string[] {
  return (['html', 'pdf', 'rtf', 'xml'] as const).flatMap((format) => {
    const url = urls[format];
    return url === undefined ? [] : [markdownLink(format.toUpperCase(), url)];
  });
}

/** A record value that is a web URL, rendered as a link rather than as text. */
export const WEB_URL = /^https?:\/\/\S+$/;

/** Render a record's nested fields in order, retaining each list item and link destination. */
export function renderFields(value: object): string {
  return Object.entries(value)
    .flatMap(([key, field]) => {
      if (Array.isArray(field)) {
        return [
          `${key} ${field.map((item: string) => (WEB_URL.test(item) ? markdownLink(item, item) : escapeMarkdownInline(item))).join(', ')}`,
        ];
      }
      if (typeof field !== 'string') return [];
      return [
        WEB_URL.test(field) ? markdownLink(key, field) : `${key} ${escapeMarkdownInline(field)}`,
      ];
    })
    .join(' · ');
}

const VIENNA_DATE = new Intl.DateTimeFormat('en-CA', {
  day: '2-digit',
  month: '2-digit',
  timeZone: 'Europe/Vienna',
  year: 'numeric',
});

/** Today's date in Austria (Europe/Vienna), ISO `YYYY-MM-DD`. */
export function todayInAustria(): string {
  return VIENNA_DATE.format(new Date());
}

/** Months with 30 days — the only non-February lengths a day of 31 can overshoot. */
const THIRTY_DAY_MONTHS = new Set([4, 6, 9, 11]);

/** Shape pattern for ISO `YYYY-MM-DD` calendar dates (month 01–12, day 01–31). */
const ISO_DATE_SHAPE = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/u;

/**
 * True when `value` is a shape-valid `YYYY-MM-DD` naming a day the month actually has:
 * month 01–12, day 01–31 bounded by the four 30-day months and February's 28/29-day leap-year split.
 */
export function isRealCalendarDate(value: string): boolean {
  if (!ISO_DATE_SHAPE.test(value)) return false;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  if (month === 2) {
    const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    return day <= (leapYear ? 29 : 28);
  }
  return day <= (THIRTY_DAY_MONTHS.has(month) ? 30 : 31);
}

/**
 * An ISO calendar date (YYYY-MM-DD), validated client-side before any upstream call — an
 * impossible date is an input error at every tool that takes one, never a silent upstream
 * rejection reinterpreted downstream.
 *
 * The pattern bounds month and day because it is what reaches the advertised JSON Schema
 * (`pattern`), so a schema-validating client rejects `2026-99-99` without a round trip; the
 * refinement then catches the shape-valid impossibilities a pattern cannot express (31 April,
 * 29 February outside a leap year) and does not serialize.
 */
export const isoDateString = z
  .string()
  .regex(ISO_DATE_SHAPE, 'Expected an ISO calendar date in YYYY-MM-DD form.')
  .refine(isRealCalendarDate, 'No such calendar date — check the day against the month and year.');

/**
 * A free-text search filter, validated client-side: a supplied value must carry a
 * non-whitespace character. RIS reads an empty filter as no filter and ignores some
 * whitespace-only ones, so the schema rejects both `""` and whitespace-only strings and
 * advertises `/\S/u` in JSON Schema. On these `readOnlyHint: true` tools, mcp-ts-core's
 * `blank_as_absent` repair turns an optional `""` into `undefined` (omitted) for form-based
 * MCP clients, while whitespace-only values remain rejected with the message below.
 *
 * A decomposed letter ("u" plus a combining mark) is read as the composed one, the form RIS's
 * text holds. `overwrite` leaves the advertised schema as it is.
 */
export const filterText = z
  .string()
  .regex(
    /\S/u,
    'Blank or whitespace-only — send a value, or omit the field to leave it unfiltered.',
  )
  .overwrite(composeText);

/** A possible German spelling, never a substitute for a literal first attempt. */
export function umlautSpelling(value: string): string | undefined {
  if (/[äöü]/iu.test(value)) return;
  const spelling = value.replace(/(?:[ao]|(?<![aeq])u)e/giu, (pair) =>
    `${pair.charAt(0)}\u0308`.normalize('NFC'),
  );
  return spelling === value ? undefined : spelling;
}

const UMLAUT_HINT =
  'RIS matches umlauts as written. If these letters stand for umlauts, retry with';

/** Suggest changes to applied fields on a miss, before any query or norm rewrites. */
export function umlautHint(fields: {
  title?: string | undefined;
  query?: string | undefined;
  norm?: string | undefined;
}): string | undefined {
  const changes: string[] = [];
  for (const [field, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    const spelling = umlautSpelling(value);
    if (spelling !== undefined) changes.push(`${field}: ${JSON.stringify(spelling)}`);
  }
  return changes.length > 0 ? `${UMLAUT_HINT} ${changes.join(', ')}.` : undefined;
}

/** The other notices on these tools contain authored Markdown, including wildcard examples. */
export const spellingNoticeTrailer = {
  render: (notice: string) =>
    notice.includes(UMLAUT_HINT) ? escapedNoticeTrailer.render(notice) : `> ${notice}`,
};

const PHRASE_PAIRS = new Set(['„“', '“”', '„”', '»«', '«»', '‚‘']);

/** Fold complete full-text phrases only. Never cross an existing straight quote or edit its contents. */
export function foldQuery(query: string | undefined): {
  query: string | undefined;
  notice?: string;
} {
  if (query === undefined) return { query };
  let quoted = false;
  let opener = -1;
  let start = 0;
  const parts: string[] = [];
  for (const mark of query.matchAll(/["„“”»«‚‘]/gu)) {
    const i = mark.index;
    if (mark[0] === '"') {
      quoted = !quoted;
      opener = -1;
    } else if (!quoted) {
      if (opener >= 0 && i > opener + 1 && PHRASE_PAIRS.has(`${query[opener]}${mark[0]}`)) {
        parts.push(query.slice(start, opener), '"', query.slice(opener + 1, i), '"');
        start = i + 1;
        opener = -1;
      } else {
        opener = i;
      }
    }
  }
  if (start === 0) return { query };
  parts.push(query.slice(start));
  return {
    query: parts.join(''),
    notice:
      'Searched typographic phrases in query with straight double quotes so RIS matches each phrase exactly.',
  };
}

const PAGE_SIZE_REJECTION =
  'Expected a whole number 1–100 (default 20) — it is served as a page of 10 or 20; raise page to read further results.';

/**
 * Documents per page on every paginated tool: any whole number 1–100, served by
 * {@link servePageSize} at one of the two RIS sizes the tools send. RIS takes only 10, 20, 50,
 * or 100 (`DokumenteProSeite`), and pages of 50 or 100 records are too large to return on both
 * response surfaces, so the service's larger sizes stay unused here. The 100 ceiling, RIS's
 * largest page, bounds absurd input; `min`/`max`/`int` reach the advertised JSON Schema, so a
 * schema-validating client rejects 0, 1.5, or 101 before the call.
 */
export const pageSizeParam = z
  .number({ error: PAGE_SIZE_REJECTION })
  .int({ error: PAGE_SIZE_REJECTION })
  .min(1, { error: PAGE_SIZE_REJECTION })
  .max(100, { error: PAGE_SIZE_REJECTION })
  .optional()
  .describe(
    'Documents per page, 1–100 (default 20). Served as a page of 10 (1–10) or 20 (11–100), with a notice when that differs. For more results, keep the size and raise page.',
  );

/** A page size the paginated tools send RIS. */
type ServedPageSize = Extract<RisPageSize, 10 | 20>;

/** How one requested `page_size` is served. */
export interface ServedPage {
  /** The enrichment sentence disclosing a served size that differs from the request. */
  readonly notice?: string;
  /** The size to send RIS; absent when page_size was omitted, so RIS applies its default 20. */
  readonly pageSize?: ServedPageSize;
}

/**
 * Map a requested `page_size` onto the size the tools send RIS: 10 for 1–10, 20 for 11–100.
 * The served size depends on the request alone, so a caller holding page_size constant while
 * raising page reads every row once, and `page` / `pageSize` / `totalCount` / `truncated` stay
 * exact at the served size. Rounding 11–19 up rather than down never serves fewer rows than the
 * default 20 would.
 */
export function servePageSize(requested: number | undefined): ServedPage {
  if (requested === undefined) return {};
  const pageSize: ServedPageSize = requested <= 10 ? 10 : 20;
  if (pageSize === requested) return { pageSize };
  return {
    notice: `page_size ${requested} served as ${pageSize} — this server serves pages of 10 or 20 documents, so page steps through pages of ${pageSize}.`,
    pageSize,
  };
}

/**
 * Join notice sentences, in order, into the one string `ctx.enrich.notice` carries — it is
 * last-wins, so a page-size disclosure and zero-hit guidance must share a single call.
 * Undefined when no sentence applies.
 */
export function joinNotices(...notices: [...(string | undefined)[], string]): string;
export function joinNotices(...notices: readonly (string | undefined)[]): string | undefined;
export function joinNotices(...notices: readonly (string | undefined)[]): string | undefined {
  const present = notices.filter((notice) => notice !== undefined);
  return present.length > 0 ? present.join(' ') : undefined;
}

/** Description of `sort_direction` on every search tool. */
export const SORT_DIRECTION_DESCRIPTION =
  'Sort direction; applies only with sort_by. Without it the direction is ignored, with a notice naming the sort_by values this search takes.';

const EITHER_OF = new Intl.ListFormat('en', { type: 'disjunction' });

/**
 * The notice for a `sort_direction` sent without `sort_by`, or undefined when the direction
 * applied. The request builder sends RIS no direction on its own, because RIS would apply it to
 * a default column that differs by application. `accepted` holds the `sort_by` values the search
 * takes; `selection` names the caller's court or collection, for the ones that take none.
 */
export function unusedSortDirectionNotice(
  input: { readonly sort_by?: string | undefined; readonly sort_direction?: string | undefined },
  accepted: readonly string[],
  selection = 'this search',
): string | undefined {
  if (input.sort_direction === undefined || input.sort_by !== undefined) return;
  const ignored = `Ignored sort_direction (${input.sort_direction}) because it applies only with sort_by`;
  return accepted.length > 0
    ? `${ignored} — RIS's default order applies. To sort this search, set sort_by to ${EITHER_OF.format(accepted)}.`
    : `${ignored}, which takes no value for ${selection} — RIS's default order applies.`;
}

/** One date window a tool takes: its `_from` field and value, then its `_to` field and value. */
export type DateWindow = readonly [
  fromField: string,
  from: string | undefined,
  toField: string,
  to: string | undefined,
];

/**
 * The notice for every window whose `_from` is later than its `_to`, or undefined when none is.
 * A reversed window holds no dates, so the tools answer it with an empty page instead of a RIS
 * request — RIS answers most reversed windows with an empty page a caller cannot tell from a
 * real zero-hit, and on Erlaesse with every decree that has no entry-into-force date. Both
 * bounds are `isoDateString` values, so string order is date order; equal bounds are a one-day
 * window, and a one-sided window is open, never reversed. The values are validated dates and
 * the fields are literals, so the notice needs no Markdown escaping.
 */
export function reversedWindowNotice(windows: readonly DateWindow[]): string | undefined {
  const reversed = windows.flatMap(([fromField, from, toField, to]) =>
    from !== undefined && to !== undefined && from > to ? [{ from, fromField, to, toField }] : [],
  );
  if (reversed.length === 0) return undefined;
  const pairs = reversed.map((w) => `${w.fromField} ${w.from} is after ${w.toField} ${w.to}`);
  const swaps = reversed.map((w) => `${w.fromField} ${w.to}, ${w.toField} ${w.from}`);
  return `${pairs.join('; ')} — a reversed window holds no dates, so nothing matches and RIS was not queried. Retry with the bounds swapped: ${swaps.join('; ')}.`;
}

/**
 * The `enrichmentTrailer.notice` entry for a tool whose notice can quote caller text. The
 * framework writes a notice into `content[]` as authored Markdown, so this escapes the whole
 * notice, then quotes every line: `content[]` reads back what `structuredContent.notice` holds,
 * and a one-line notice with nothing to escape renders exactly as the framework's default.
 * Escaping writes each line break as a hard break, so no quoted line is blank. Escaping where
 * the notice is built would put the backslashes into `structuredContent` too.
 */
export const escapedNoticeTrailer = {
  render: (notice: string) =>
    escapeMarkdownInline(notice)
      .split('\n')
      .map((line) => `> ${line}`)
      .join('\n'),
};

/**
 * An article token in a `norm` value: `Art` or `Art.` with optional whitespace, or `Artikel`
 * with whitespace, in any case and as a whole word; then a number with at most one attached
 * letter (`6`, `15a`) or an uppercase Roman numeral (`IX`), ending at a word boundary. A joined
 * `Artikel6` is not a token, since no arm would equal it. The keyword is matched letter by letter
 * so only the numeral is case-sensitive, and as one literal prefix, so a failed match never
 * re-reads the text after it under another alternative. Group 1 is the separator, which names
 * the token's spelling ({@link spellingOf}); group 2 is the number.
 */
const ARTICLE_TOKEN =
  /(?<![\p{L}\p{N}_])[Aa][Rr][Tt](\.?\s*|[Ii][Kk][Ee][Ll]\s+)(\d+[A-Za-z]?|[IVXLCDM]+)(?![\p{L}\p{N}_])/gu;

/** The three spellings RIS indexes an article under, in the order the expression lists them. */
const ARTICLE_SPELLINGS = [
  (number: string) => `Art${number}`,
  (number: string) => `Art ${number}`,
  (number: string) => `Artikel ${number}`,
] as const;

const SPELLING_LIST = new Intl.ListFormat('en', { type: 'disjunction' });

/** The sentence naming how RIS indexes article `number`: "Art57, Art 57, or Artikel 57". */
function spellingsSentence(number: string): string {
  return `RIS indexes an article as ${SPELLING_LIST.format(ARTICLE_SPELLINGS.map((spell) => spell(number)))}, and each spelling matches only entries indexed that way.`;
}

/**
 * The spelling a token's separator writes: none is joined, `ikel…` is Artikel, and a period or
 * whitespace is spaced — RIS reads `Art.6` and `Art 6` alike.
 */
function spellingOf(separator: string): 'artikel' | 'joined' | 'spaced' {
  if (separator === '') return 'joined';
  return /^[Ii]/u.test(separator) ? 'artikel' : 'spaced';
}

/**
 * The `norm` grammar's only pairing delimiters: `(`, `)`, and `"`. A value carrying one is sent
 * as written, since an arm wrapped around it could pair the caller's delimiter with another
 * arm's ({@link rewriteNormArticles}, {@link delimitedArticleAdvice}).
 */
const PAIRING_DELIMITER = /[()"]/u;

/** A `norm` value rewritten to search its articles under every spelling RIS indexes. */
export interface NormRewrite {
  /**
   * The `Norm` expression to send: one parenthesized arm per spelling, then the value as written
   * when its articles mix spellings, joined by ODER.
   */
  readonly expression: string;
  /** The sentence naming the expression, quoting caller text — escape it when rendering. */
  readonly notice: string;
}

/**
 * Rewrite the article tokens in a `norm` value so RIS searches every spelling it indexes an
 * article under. RIS matches a norm's tokens in any order and reads a period as nothing, yet
 * `Art6`, `Art 6`, and `Artikel 6` never match one another, so `Art. 6 DSGVO` is sent as
 * `(Art6 DSGVO) ODER (Art 6 DSGVO) ODER (Artikel 6 DSGVO)`, and so is `DSGVO Art6`: each arm
 * the value with every token in one spelling. The result is a superset of the value as written
 * by construction. When every token shares one spelling, one arm reproduces the value: a joined
 * value is its own joined arm, the spaced arm matches whatever an `Art.` spelling did, and an
 * `Artikel` value is its own Artikel arm. When the tokens mix spellings (`Art6 DSGVO UND Art. 7
 * DSGVO`) no arm does, so the value as written is sent as a fourth arm. RIS evaluates `ODER` in
 * this filter (`OR` is a literal word there), and a caller's own UND, ODER, or NICHT keeps its
 * meaning inside each arm.
 *
 * Undefined, so the value is sent as written, when it holds no token or carries a
 * {@link PAIRING_DELIMITER}.
 */
export function rewriteNormArticles(norm: string): NormRewrite | undefined {
  if (PAIRING_DELIMITER.test(norm)) return undefined;
  const value = norm.trim();
  const tokens = Array.from(value.matchAll(ARTICLE_TOKEN));
  const first = tokens[0]?.[2];
  if (first === undefined) return undefined;
  const spellings = new Set(tokens.map(([, separator = '']) => spellingOf(separator)));
  const arms: string[] = ARTICLE_SPELLINGS.map((spell) =>
    value.replace(ARTICLE_TOKEN, (_token: string, _separator: string, number: string) =>
      spell(number),
    ),
  );
  if (spellings.size > 1) arms.push(value);
  const expression = arms.map((arm) => `(${arm})`).join(' ODER ');
  // Spelled out for the first article; the expression shows every article's arms.
  return { expression, notice: `norm searched as ${expression} — ${spellingsSentence(first)}` };
}

/**
 * The zero-hit advice for a `norm` value sent as written although it holds an article token,
 * because it carries `(`, `)`, or `"` ({@link rewriteNormArticles}): RIS matched each article in
 * that one spelling. Undefined for any other value.
 */
export function delimitedArticleAdvice(norm: string): string | undefined {
  if (!PAIRING_DELIMITER.test(norm)) return;
  const number = norm.matchAll(ARTICLE_TOKEN).next().value?.[2];
  if (number === undefined) return;
  return `norm carries ( ) or ", so it was sent as written and each article matched only as spelled — ${spellingsSentence(number)} Drop the ( ) and " to search every spelling, or copy the exact string from a result's norms_cited.`;
}

/** Where a pre-validation fold sits: the tool or resource, and the field it serves. */
export interface FoldSite {
  /** Tool or resource name, e.g. `ris_search_case_law` or `ris_document`. */
  readonly definition: string;
  /** Input field or URI template variable, e.g. `court`. */
  readonly field: string;
}

/** An enum field as a definition declares it: required, optional, or defaulted. */
type EnumField = z.ZodEnum | z.ZodOptional<z.ZodEnum> | z.ZodDefault<z.ZodEnum>;

/** The codes an {@link EnumField} accepts. */
function enumCodes(field: EnumField): string[] {
  return (field instanceof z.ZodEnum ? field : field.unwrap()).options.map(String);
}

/**
 * Argument values a fold rewrote. Attributes are the definition and field names, both
 * author-defined, never the caller's text.
 */
const foldedValues = createCounter(
  'ris.input.folded',
  'Argument values an input fold rewrote to the form their field takes',
  '{values}',
);

/**
 * Record one folded argument on `ris.input.folded` and write one info log line naming the
 * definition, field, and folded value (never the raw caller text).
 */
export function recordInputFold(
  site: FoldSite,
  folded: unknown,
  stage: 'before validation' | 'in handler' = 'before validation',
): void {
  foldedValues.add(1, {
    'ris.input.definition': site.definition,
    'ris.input.field': site.field,
  });
  logger.info(
    `Folded ${site.definition} ${site.field} to ${JSON.stringify(folded)} ${stage}.`,
    requestContextService.createRequestContext({
      operation: 'FoldInputSpelling',
      additionalContext: { ...site, folded },
    }),
  );
}

/**
 * `field` behind a fold that rewrites a string argument before the enum validates it, unless
 * `RIS_FOLD_INPUT_SPELLINGS` is false. A rewrite writes one log line naming the definition, the
 * field, and the code, and adds one to `ris.input.folded`; a value already its code does
 * neither. The fold has no request context, so the line goes through the global logger, and it
 * runs once per parse: a call the framework repairs and parses again folds again.
 *
 * Pass the enum with its `.default()` or `.optional()` already applied and chain `.describe()`
 * on the result: the advertised JSON Schema is the inner enum's, so `enum`, `default`, and
 * `required` stay as before — a `.default()` outside the preprocess is dropped from the schema,
 * and a `.describe()` only inside it trips the `describe-on-fields` lint. The description keeps
 * offering only the codes, since that is what the schema advertises.
 */
function foldBeforeValidation<T extends EnumField>(
  field: T,
  site: FoldSite,
  fold: (value: string) => unknown,
) {
  return z.preprocess((value) => {
    if (typeof value !== 'string' || !getServerConfig().foldInputSpellings) return value;
    const folded = fold(value);
    if (folded !== value) recordInputFold(site, folded);
    return folded;
  }, field);
}

/** Section kind implied by a leading prefix on `section_from`/`section_to`. */
export type InferredSectionType = 'Anlage' | 'Artikel' | 'Paragraph';

/** One stripped section bound and the `section_type` its prefix implied. */
export interface SectionPrefixFold {
  readonly inferredType: InferredSectionType;
  readonly value: string;
}

/**
 * Leading section prefix (`§`, `§§`, `Paragraph`, `Art.`, `Art`, `Artikel`, `Anl.`, `Anl`,
 * `Anlage`, case-insensitive; whitespace required after full words) followed by a bare RIS
 * section identifier (`\d+[A-Za-z]?` or canonical uppercase Roman numeral with optional single
 * lowercase letter suffix, e.g. `IV`, `XIIIa`). Anchored with disjoint prefix heads and no nested
 * quantifiers so execution stays linear on any input.
 */
const SECTION_PREFIX = new RegExp(
  String.raw`^(?:§§?\s*|[Pp][Aa][Rr][Aa][Gg][Rr][Aa][Pp][Hh]\s+|([Aa][Rr][Tt])(?:\.?\s*|[Ii][Kk][Ee][Ll]\s+)|([Aa][Nn][Ll])(?:\.?\s*|[Aa][Gg][Ee]\s+))(\d+[A-Za-z]?|${CANONICAL_ROMAN}[a-z]?)$`,
  'u',
);

/**
 * Strip a leading section prefix from a `section_from`/`section_to` value when followed by a
 * bare RIS section identifier (`6`, `1a`, `IV`). Returns `undefined` when the value carries no
 * recognized prefix, is a bare prefix (`"§"`, `"Art."`), or includes text past the identifier.
 */
export function foldSectionPrefix(value: string): SectionPrefixFold | undefined {
  const match = SECTION_PREFIX.exec(value.trim());
  if (match === null) return undefined;
  const [, art, anl, bare] = match;
  if (bare === undefined) return undefined;
  const inferredType: InferredSectionType =
    art !== undefined ? 'Artikel' : anl !== undefined ? 'Anlage' : 'Paragraph';
  return { inferredType, value: bare };
}

/**
 * A code-valued enum parameter that also accepts its code in any letter case and with
 * surrounding whitespace — `Vfgh`, `VFGH`, ` vfgh ` — folded to the code before the enum
 * validates it ({@link foldBeforeValidation}). Matching ignores case only while no two codes
 * share a lowercase form, so the fold names one code or none; any other value reaches the enum
 * as sent and is rejected as before.
 */
export function foldCodeCase<T extends EnumField>(field: T, site: FoldSite) {
  const codes = enumCodes(field);
  const byLowercase = new Map(codes.map((code) => [code.toLowerCase(), code]));
  if (byLowercase.size !== codes.length) {
    throw new Error(`${site.definition} ${site.field}: two codes differ only in letter case.`);
  }
  return foldBeforeValidation(
    field,
    site,
    (value) => byLowercase.get(value.trim().toLowerCase()) ?? value,
  );
}

/**
 * A state-valued enum parameter that also accepts the state's German or English name in any
 * capitalization ({@link foldStateName}), folded to the code before the enum validates it
 * ({@link foldBeforeValidation}).
 */
export function foldStateNames<T extends z.ZodDefault<z.ZodEnum> | z.ZodOptional<z.ZodEnum>>(
  field: T,
  site: FoldSite,
) {
  const accepted = new Set(enumCodes(field));
  return foldBeforeValidation(field, site, (value) => foldStateName(value, accepted));
}

/**
 * The reasons every search-family tool declares for a failure raised below the
 * handler — in the request builder or in `RisService`. Each tool still declares its own
 * full `errors[]` inline (the contract is part of its public surface); this union is only
 * the subset {@link failSearchError} resolves against.
 */
type AccessFailure = 'access_denied' | 'rate_limited';
type SearchFailureReason =
  AccessFailure | 'endpoint_not_found' | 'invalid_query' | 'upstream_error' | 'upstream_timeout';

/** The slice of a handler `ctx` the search-failure mappers need. */
interface SearchFailureContext<R extends string = SearchFailureReason> {
  readonly fail: TypedFail<R>;
}

/** The wait a throttle imposes on an optional read, including RIS's own delay in whole seconds when supplied. */
export function throttleAdvice(error: McpError): string {
  const wait = error.data?.retryAfter;
  const delay = typeof wait === 'number' && Number.isSafeInteger(wait) && wait >= 0;
  return delay
    ? `Honor Retry-After (${wait} s) before retrying with fewer concurrent requests.`
    : 'Wait before retrying with fewer concurrent requests.';
}

/** Replace generic retry advice when a secondary search failed for a known HTTP reason. */
export function searchRefusalAdvice(error: McpError): string | undefined {
  switch (error.code) {
    case JsonRpcErrorCode.Forbidden:
      return 'RIS refused access. Ask the operator to check access before retrying.';
    case JsonRpcErrorCode.NotFound:
      return 'RIS did not find the API endpoint. Ask the operator to check RIS_API_BASE_URL.';
    case JsonRpcErrorCode.RateLimited:
      return `RIS was limiting requests. ${throttleAdvice(error)}`;
    default:
      return undefined;
  }
}

/** Keep HTTP diagnostics and the wait, never the response body captured for service use. */
function refusedRequest(error: McpError) {
  const { status, statusCode, statusText, errorSource, operation, retryAttempts, retryAfter } =
    error.data ?? {};
  return { status, statusCode, statusText, errorSource, operation, retryAttempts, retryAfter };
}

/** Both hosts can throttle or deny a request. Document 404s have a separate recovery. */
export function failAccessError(
  error: McpError,
  ctx: SearchFailureContext<AccessFailure>,
): McpError {
  if (error.code === JsonRpcErrorCode.Forbidden) {
    return ctx.fail('access_denied', error.message, refusedRequest(error));
  }
  if (error.code === JsonRpcErrorCode.RateLimited) {
    return ctx.fail('rate_limited', error.message, refusedRequest(error));
  }
  return error;
}

/** A 404 on an API route cannot establish whether any records match. */
export function failApiError(
  error: McpError,
  ctx: SearchFailureContext<AccessFailure | 'endpoint_not_found'>,
): McpError {
  return error.code === JsonRpcErrorCode.NotFound
    ? ctx.fail('endpoint_not_found', error.message, refusedRequest(error))
    : failAccessError(error, ctx);
}

/**
 * Framework codes raised below the handler, mapped to the contract reason describing them.
 *
 * - `ValidationError` — a schema-valid but unsupported parameter combination the request
 *   builder rejected locally, before any upstream call.
 * - `ServiceUnavailable` — RIS unreachable, degraded, or serving an HTML error page.
 * - `Timeout` — the request deadline elapsed. Its own reason rather than a widened
 *   `upstream_error` guard: `ctx.fail` resolves the code from the contract entry, so folding
 *   the two would put -32000 back on the wire for every deadline.
 */
const REASON_BY_CODE = new Map<JsonRpcErrorCode, SearchFailureReason>([
  [JsonRpcErrorCode.ValidationError, 'invalid_query'],
  [JsonRpcErrorCode.ServiceUnavailable, 'upstream_error'],
  [JsonRpcErrorCode.Timeout, 'upstream_timeout'],
]);

/**
 * Input fields a tool routes to a request-builder param of another name, keyed by the builder
 * param — e.g. `{ state: 'state_era' }` where a state-scope rejection is cured by the era.
 * Every other builder param is its snake_case input field written in camelCase.
 */
export type BuilderParamFields = Readonly<Record<string, string>>;

/** The input field a request-builder param carries: its camelCase name in snake_case. */
export function inputFieldOf(param: string): string {
  return param.replace(/[A-Z]/gu, (c) => `_${c.toLowerCase()}`);
}

/**
 * The `invalid_query` recovery for a parameter rejected locally, before any RIS request: it
 * names the input field to correct and, when given, the values that field takes. A local
 * rejection is never a page past the end, so it overrides the declared `invalid_query`
 * recovery, which leads with paging because RIS answers an out-of-range page with an error
 * indistinguishable from a bad value. Spread it into `ctx.fail`'s data.
 */
export function localRejectionRecovery(
  field: string,
  accepted: readonly unknown[] = [],
): { recovery: { hint: string } } {
  return {
    recovery: {
      hint:
        accepted.length > 0
          ? `Set ${field} to one of: ${accepted.join(', ')} — or omit ${field}.`
          : `Change or drop ${field}, as the message describes.`,
    },
  };
}

/**
 * Whether `error` is an upstream fault RIS repeats on every attempt: a redirect loop or a
 * redirect to a non-HTTP target the service refused to follow, or a 501. The service marks those
 * `ServiceUnavailable` failures `retryable: false`, so a caller told to retry them is misled. A
 * `Timeout` the service opts out of its own retry is never one — the caller may still retry it.
 */
export function isUnretryableUpstream(error: McpError): boolean {
  return error.code === JsonRpcErrorCode.ServiceUnavailable && error.data?.retryable === false;
}

/**
 * The `upstream_error` data overriding its contract entry for an {@link isUnretryableUpstream}
 * fault. The entry advertises `upstream_error` as retryable after a short delay — right for an
 * unreachable host, wrong for these — and `ctx.fail` builds the wire error from the entry.
 * Spread into its data; `undefined` for any other failure, so the entry applies.
 */
export function unretryableUpstreamData(
  error: McpError,
): { recovery: { hint: string }; retryable: false } | undefined {
  if (!isUnretryableUpstream(error)) return;
  return {
    retryable: false,
    recovery: {
      hint: 'Retrying will not help: RIS answers this request the same way every time, as the message describes. A different document, citation, or search may still succeed; if this one is needed, report the message to the server operator.',
    },
  };
}

/**
 * Map a request-builder or service failure onto the declared contract, so `reason` reaches
 * the wire and the framework fills the entry's `recovery` from it — neither the builder's
 * `validationError` nor the service's framework errors carry a reason on their own. A builder
 * rejection carries `data.param` (nothing RIS returns does), and gets a recovery naming that
 * field in the caller's vocabulary instead. An unmapped code is returned untouched for the
 * framework to classify.
 *
 * Returns the error for the caller to `throw`, keeping the throw visible at the call site.
 */
export function failSearchError(
  error: unknown,
  ctx: SearchFailureContext,
  fields?: BuilderParamFields,
): unknown {
  if (!(error instanceof McpError)) return error;
  const reason = REASON_BY_CODE.get(error.code);
  if (reason === undefined) return failApiError(error, ctx);
  const param = error.data?.param;
  if (reason !== 'invalid_query' || typeof param !== 'string') {
    return ctx.fail(reason, error.message, unretryableUpstreamData(error));
  }
  const field = fields?.[param] ?? inputFieldOf(param);
  const accepted = error.data?.valid ?? error.data?.alternatives;
  return ctx.fail(
    reason,
    error.message,
    localRejectionRecovery(field, Array.isArray(accepted) ? accepted : []),
  );
}

/**
 * {@link failSearchError} for the tools that take a ministry. The request builder tags a
 * ministry it cannot resolve with `data.reason: 'unresolved_ministry'`; that rejection maps to
 * the tool's own `unresolved_ministry` contract entry, whose recovery points at the ministries
 * table, instead of the generic `invalid_query` advice. Everything else maps as usual.
 */
export function failMinistrySearchError(
  error: unknown,
  ctx: SearchFailureContext<SearchFailureReason | typeof UNRESOLVED_MINISTRY_REASON>,
  fields?: BuilderParamFields,
): unknown {
  if (error instanceof McpError && error.data?.reason === UNRESOLVED_MINISTRY_REASON) {
    return ctx.fail(UNRESOLVED_MINISTRY_REASON, error.message);
  }
  return failSearchError(error, ctx, fields);
}

/** A request-builder unsupported-parameter rejection, as the builder recorded it. */
export interface UnsupportedParam {
  /** Values of the same parameter that *are* mapped for the target application. */
  readonly alternatives: readonly string[];
  /** The builder's own parameter name, e.g. `sortBy`. */
  readonly param: string;
  /** The rejected value, when the rejection was value-specific. */
  readonly value?: string;
}

/**
 * Replace the request builder's unsupported-parameter message with one written in the
 * calling tool's own vocabulary, so the caller reads back a field it actually sent.
 *
 * The builder holds only the resolved RIS application, never the tool input that selected
 * it, so it cannot name the caller's `court`/`scope`/`collection` itself. The handler still
 * has that input in scope here, and `rewrite` returns the finished message — or `undefined`
 * to leave a combination the tool has nothing better to say about untouched.
 *
 * `param` and `application` appearing together identify that rejection; the builder's other
 * `validationError`s (state coverage, ministry expansion) already name what the caller sent
 * and pass through unchanged, as does every error from the service.
 */
export function rewriteUnsupportedParam(
  error: unknown,
  rewrite: (rejected: UnsupportedParam) => string | undefined,
): unknown {
  if (!(error instanceof McpError)) return error;
  const { data } = error;
  if (typeof data?.param !== 'string' || typeof data.application !== 'string') return error;
  const { alternatives, param, value } = data;
  const message = rewrite({
    alternatives: Array.isArray(alternatives) ? (alternatives as string[]) : [],
    param,
    ...(typeof value === 'string' && { value }),
  });
  return message === undefined ? error : validationError(message, data);
}
