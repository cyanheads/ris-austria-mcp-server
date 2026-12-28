/**
 * @fileoverview ris_search_drafts — search the federal lawmaking pipeline before promulgation:
 * ministerial review drafts (Begut) and government bills adopted by the council of ministers
 * (RegV, 2004+). `stage` routes to the owning application; the two stage-specific date filters
 * (in_review_on, decided_from/to) are guarded locally before any upstream call. Ministry inputs
 * accept an abbreviation ("BMF") — the service expands it to RIS's exact-match designation.
 * Records carry the companion documents filed with the draft (`materials` — Erläuterungen,
 * Textgegenüberstellung, WFA, covering letter, annexes), each as one opaque, per-record URL —
 * the only route to them: `ris_get_document` fetches it as `document_url`, its `format` input
 * selecting the rendition.
 * @module mcp-server/tools/definitions/ris-search-drafts
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline, markdownLink } from '@cyanheads/mcp-ts-core/utils';

import { RIS_CHANGED_SINCE_INTERVALS, RIS_STAGES } from '@/services/ris/reference/index.js';
import type {
  ChangedSinceCode,
  DraftsSearchParams,
  RisStageCode,
} from '@/services/ris/request-builder.js';
import { getRisService, type SharedSearchBudget } from '@/services/ris/ris-service.js';
import type { RisHit, RisKeyedUrls } from '@/services/ris/types.js';

import { rejectDroppedFilters } from './_dropped-filters.js';
import {
  failMinistrySearchError,
  filterText,
  foldQuery,
  isoDateString,
  joinNotices,
  pageSizeParam,
  renditionLinks,
  reversedWindowNotice,
  SORT_DIRECTION_DESCRIPTION,
  servePageSize,
  spellingNoticeTrailer,
  umlautHint,
  unusedSortDirectionNotice,
} from './_shared.js';

const STAGE_CODES = RIS_STAGES.map((s) => s.code) as [RisStageCode, ...RisStageCode[]];
const CHANGED_SINCE_CODES = RIS_CHANGED_SINCE_INTERVALS.map((i) => i.code) as [
  ChangedSinceCode,
  ...ChangedSinceCode[],
];

/** The `sort_by` values, named again by the notice for a `sort_direction` sent without one. */
const SORT_VALUES = ['date', 'ministry', 'title'] as const;

const ContentUrlsSchema = z
  .object({
    xml: z.string().optional().describe('XML rendition URL (RIS Nutzdaten schema).'),
    html: z.string().optional().describe('HTML rendition URL.'),
    pdf: z.string().optional().describe('PDF rendition URL.'),
    rtf: z.string().optional().describe('RTF rendition URL.'),
  })
  .describe('Rendition URLs of the main document (companion documents ride in materials).');

/**
 * Content types of the companion documents a draft ships beside its bill text. Everything
 * else RIS lists is either the bill itself (`MainDocument`) or one of the dozens of inline
 * formula images per record (`EmbeddedAttachment`, ~55 per record — noise for a caller).
 */
const COMPANION_CONTENT_TYPES = new Set(['Material', 'Letter', 'Attachment']);

const MaterialSchema = z
  .object({
    type: z
      .string()
      .describe(
        'Content type — Material (Erläuterungen, Textgegenüberstellung, Vorblatt/WFA), Letter (the Begleitschreiben covering the review draft), or Attachment (annex texts, e.g. treaty translations). The reliable discriminator: name is free text and varies per record.',
      ),
    name: z
      .string()
      .optional()
      .describe(
        'RIS-supplied label, as filed. Unstable across records — the same content appears as "Vorblatt und WFA", "Vorblatt+WFA", or "WFA"; "Textgegenüberstellung" or "TGÜ". Read type, not this, to classify.',
      ),
    url: z
      .string()
      .describe(
        'One rendition URL for this companion — its HTML rendition, or its PDF where RIS files no HTML one (roughly one companion in eight, nearly all of them review-draft covering letters). Pass it to ris_get_document as document_url: the extension is discarded there and format selects what comes back (markdown, html, or the RIS Nutzdaten xml of this companion, plus the companion’s own rendition URLs under urls_only), so this one URL reaches every text rendition the companion has. A PDF-only companion has none, and format: markdown there returns the text extracted from its PDF. The filename is opaque and per-record, so no document number reaches it.',
      ),
  })
  .describe('One companion document filed alongside the draft.');

const DraftRecordSchema = z
  .object({
    document_number: z
      .string()
      .describe(
        'Technical RIS document number (BEGUT_… or REGV_-prefixed) — pass together with the stage’s application to ris_get_document.',
      ),
    stage: z
      .string()
      .describe(
        'Pipeline stage the record belongs to: review_drafts (Begut) or government_bills (RegV).',
      ),
    title: z.string().optional().describe('Full document title, HTML markup stripped.'),
    short_title: z.string().optional().describe('Short title (Kurztitel), where assigned.'),
    abbreviation: z
      .string()
      .optional()
      .describe(
        'The bill’s short form (Abkuerzung), where the record carries one. For a bill that enacts a new law, ris_search_legislation title matches it once the law is in force; an amending bill ("…-Novelle", "AbgÄG 2026") folds into the law it amends and has no consolidated entry of its own.',
      ),
    keywords: z
      .string()
      .optional()
      .describe(
        'Keywords (Schlagworte), where present — one string as RIS writes it, separators included.',
      ),
    ministry: z
      .string()
      .optional()
      .describe('Submitting ministry (EinbringendeStelle / Organ), where the record carries one.'),
    review_start: z
      .string()
      .optional()
      .describe(
        'Start of the public review window (Beginn der Begutachtungsfrist) — review_drafts only.',
      ),
    review_deadline: z
      .string()
      .optional()
      .describe(
        'End of the public review window (Ende der Begutachtungsfrist) — review_drafts only.',
      ),
    decided: z
      .string()
      .optional()
      .describe('Council-of-ministers adoption date (Beschlussdatum) — government_bills only.'),
    document_url: z
      .string()
      .optional()
      .describe(
        'RIS web view of the draft (DokumentUrl). Pass it to ris_get_document as document_url to read the draft itself; its explanatory notes and redline are in materials.',
      ),
    materials: z
      .array(MaterialSchema)
      .describe(
        'Companion documents filed with the draft — the Erläuterungen (explanatory notes, carrying the reasoning the bill text omits), Textgegenüberstellung (redline against the current law), Vorblatt/WFA (impact assessment), the covering letter, and any annexes. Read one by passing its url to ris_get_document as document_url. Empty when the ministry filed none; coverage is uneven by design.',
      ),
    content_urls: ContentUrlsSchema,
  })
  .describe('One pipeline document — a review draft or a government bill.');

type DraftRecord = z.infer<typeof DraftRecordSchema>;

/** Pick the four core rendition URLs off a normalized URL set. */
function pickContentUrls(urls: RisKeyedUrls): DraftRecord['content_urls'] {
  const { html, pdf, rtf, xml } = urls;
  return {
    ...(xml !== undefined && { xml }),
    ...(html !== undefined && { html }),
    ...(pdf !== undefined && { pdf }),
    ...(rtf !== undefined && { rtf }),
  };
}

/**
 * Pick the draft's companion documents off a normalized hit. `normalizeHit` parses every
 * content reference; the main document's renditions are already served as `content_urls`,
 * and the inline formula images are per-record temporary files with nothing to read.
 *
 * One URL per companion, not the rendition set RIS lists: `ris_get_document` validates a
 * companion URL's extension and then discards it, rebuilding the rendition from its own
 * `format` input, so every spelling of the URL is the same handle. HTML is preferred — the
 * rendition the default `markdown` format reads, and the one that opens in a browser.
 *
 * The fallback is not a guard against an impossible state. 2,829 of the 23,483 companions
 * across the full live Begut + RegV corpus (12.0%) carry no HTML rendition — 2,820 Begut
 * covering letters and 9 RegV treaty texts — and RIS 404s a rendition it does not list, so
 * those have no text rendition; `ris_get_document` reads their text from the PDF instead.
 */
function pickMaterials(hit: RisHit): DraftRecord['materials'] {
  return hit.contentReferences.flatMap((reference) => {
    const { name, type, urls } = reference;
    if (type === undefined || !COMPANION_CONTENT_TYPES.has(type)) return [];
    const url = urls.html ?? urls.pdf ?? urls.xml ?? urls.rtf;
    if (url === undefined) return [];
    return [{ type, ...(name !== undefined && { name }), url }];
  });
}

/** Map a normalized RIS hit (Begut/RegV ride the Bundesrecht controller) to the record shape. */
function toRecord(hit: RisHit, stage: string): DraftRecord {
  const base: DraftRecord = {
    content_urls: pickContentUrls(hit.contentUrls),
    document_number: hit.documentNumber,
    materials: pickMaterials(hit),
    stage,
    ...(hit.documentUrl !== undefined && { document_url: hit.documentUrl }),
  };
  const md = hit.metadata;
  if (md.controller === 'Bundesrecht') {
    const ministry = md.ministry ?? hit.submitter ?? hit.organ;
    return {
      ...base,
      ...(md.abbreviation !== undefined && { abbreviation: md.abbreviation }),
      ...(md.decided !== undefined && { decided: md.decided }),
      ...(md.keywords !== undefined && { keywords: md.keywords }),
      ...(ministry !== undefined && { ministry }),
      ...(md.reviewStart !== undefined && { review_start: md.reviewStart }),
      ...(md.reviewDeadline !== undefined && { review_deadline: md.reviewDeadline }),
      ...(md.shortTitle !== undefined && { short_title: md.shortTitle }),
      ...(md.title !== undefined && { title: md.title }),
    };
  }
  return base;
}

export const risSearchDrafts = tool('ris_search_drafts', {
  title: 'Search Draft Legislation',
  description:
    'Search Austria’s federal lawmaking pipeline BEFORE promulgation — the monitoring counterpart to ris_search_gazette (what will become law). stage selects the phase: review_drafts (Begutachtungsentwürfe — draft laws a ministry has put into public review, before any government bill exists) or government_bills (Regierungsvorlagen — bills the council of ministers adopted and submitted to parliament, 2004+). Filter by query (full text), title, ministry (accepts an abbreviation like "BMF" — expanded to RIS’s exact designation; the historical name at submission time counts), in_review_on (review_drafts only — drafts whose review window covers the date; today = "what is in Begutachtung right now"), or decided_from/to (government_bills only — council adoption date). changed_since gives coarse recency. Each record carries materials — the companion documents filed with the draft (Erläuterungen, Textgegenüberstellung, Vorblatt/WFA, covering letter, annexes); the Erläuterungen carry the drafting reasoning the bill text omits, and passing a materials[].url to ris_get_document as document_url is the only way to read one (format there picks the rendition returned). Documents are preparatory, not binding law. Ministry codes: ris_list_reference topic ministries.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    stage: z
      .enum(STAGE_CODES)
      .describe(
        'Which pipeline stage to search — one per call. review_drafts (Begut, ministerial review) or government_bills (RegV, council-adopted bills). Details: ris_list_reference topic stages.',
      ),
    query: filterText
      .optional()
      .describe(
        'Full-text search (Suchworte). Boolean operators UND/ODER/NICHT (AND/OR/NOT are not operators here), parentheses, quoted phrases (paired typographic quotes such as „…“ and «…» in full text are searched as straight double quotes with a notice); wildcard * is trailing-only. Omit to leave unfiltered ("" reads as omitted; whitespace-only values are rejected). Write umlauts as ä, ö or ü. RIS ignores letter case and treats ss and ß alike.',
      ),
    title: filterText
      .optional()
      .describe(
        'Title search (Titel) — phrase field: * allowed leading or trailing with ≥2 characters beside it. Omit to leave unfiltered ("" reads as omitted; whitespace-only values are rejected). Write umlauts as ä, ö or ü. RIS ignores letter case and treats ss and ß alike.',
      ),
    ministry: filterText
      .optional()
      .describe(
        'Submitting ministry (EinbringendeStelle). Accepts an abbreviation ("BMF", "BMWET") or a full designation; use the ministry’s name at the time of submission. An abbreviation missing from the table is rejected; a full designation missing from it is sent as written. Table: ris_list_reference topic ministries. Omit to leave unfiltered ("" reads as omitted; whitespace-only values are rejected).',
      ),
    in_review_on: isoDateString
      .optional()
      .describe(
        'review_drafts only. Drafts whose public-review window covers this date (YYYY-MM-DD). Today = drafts currently in Begutachtung.',
      ),
    decided_from: isoDateString
      .optional()
      .describe('government_bills only. Earliest council-of-ministers adoption date (YYYY-MM-DD).'),
    decided_to: isoDateString
      .optional()
      .describe('government_bills only. Latest adoption date (YYYY-MM-DD).'),
    changed_since: z
      .enum(CHANGED_SINCE_CODES)
      .optional()
      .describe(
        'Coarse recency filter — documents changed in RIS within the interval. For exact windows use ris_track_changes.',
      ),
    sort_by: z
      .enum(SORT_VALUES)
      .optional()
      .describe(
        'Sort column: date (review deadline or adoption date per stage), ministry, or title. Default: upstream order.',
      ),
    sort_direction: z
      .enum(['ascending', 'descending'])
      .optional()
      .describe(SORT_DIRECTION_DESCRIPTION),
    page: z.number().int().min(1).optional().describe('1-based result page. Default 1.'),
    page_size: pageSizeParam,
  }),
  inputAliases: { limit: 'page_size' },
  output: z.object({
    results: z
      .array(DraftRecordSchema)
      .describe(
        'Matching pipeline documents for the requested page. Totals and paging in enrichment.',
      ),
  }),
  enrichment: {
    totalCount: z.number().describe('Total matching documents across all pages.'),
    page: z.number().describe('1-based page number RIS served.'),
    pageSize: z.number().describe('Page size RIS applied.'),
    truncated: z
      .boolean()
      .optional()
      .describe('Present and true when more pages exist beyond this one — raise page to continue.'),
    notice: z
      .string()
      .optional()
      .describe(
        'The served page size when it differs from page_size; then, when sort_direction came without sort_by, that it was ignored and the sort_by values to use; then zero-hit guidance — the likely cause and the concrete next call; or, when the check of a filter made only of symbols could not finish, that RIS may have dropped it. A reversed window (decided_from later than decided_to) is answered without a RIS request: 0 documents, and the swapped bounds to retry with in place of the guidance.',
      ),
  },
  enrichmentTrailer: { notice: spellingNoticeTrailer },
  errors: [
    {
      reason: 'stage_filter_mismatch',
      code: JsonRpcErrorCode.ValidationError,
      when: 'in_review_on was combined with stage: government_bills, or decided_from/to with stage: review_drafts — rejected locally before any upstream call; the message names the offending pair.',
      recovery:
        'Drop the named filter or switch stage: in_review_on applies only to stage: review_drafts; decided_from/to only to stage: government_bills.',
    },
    {
      reason: 'unresolved_ministry',
      code: JsonRpcErrorCode.ValidationError,
      when: 'ministry is an abbreviation-shaped value matching no row of the RIS ministries table (the message names the closest matches), or a ministry the table lists only for another issuer parameter (the message names the parameters that accept it) — rejected locally before any upstream call. A value the table does not know that contains a space is sent to RIS as written instead.',
      recovery:
        'Pass a ministry abbreviation or full designation from ris_list_reference topic ministries whose "Accepted by" includes einbringende_stelle — the message names the closest matches when there are any.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_query',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A page past the last page of results; or RIS dropping a text filter whose value holds no Latin letter or digit 0–9, such as "!!!", which leaves the search unfiltered by it — the message names the field; or RIS rejecting a value in-band (the Client error message is passed through verbatim, in German, and it does not name the page).',
      recovery:
        'For a page past the end, request a lower page, starting from 1. Otherwise correct the parameter named in the message. Ministry codes: ris_list_reference topic ministries.',
      thrownBy: 'service',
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
      reason: 'endpoint_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The RIS API endpoint returned HTTP 404. The number of matches is unknown.',
      retryable: false,
      recovery: 'Ask the operator to check RIS_API_BASE_URL and the requested API path.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_error',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'RIS is unreachable, returned a server error, or served an HTML error page.',
      retryable: true,
      recovery:
        'RIS is temporarily unavailable — retry after a short delay. If it persists, reduce page_size to 10 or narrow the query.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_timeout',
      code: JsonRpcErrorCode.Timeout,
      when: 'RIS did not answer the search within the request deadline.',
      retryable: true,
      recovery:
        'RIS did not answer in time — retry the same search shortly, or make it cheaper upstream: drop leading wildcards, reduce page_size to 10, or narrow the date range.',
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    const {
      decided_from: decidedFrom,
      decided_to: decidedTo,
      in_review_on: inReviewOn,
      ministry,
      query,
      stage,
      title,
    } = input;

    const mismatch = (message: string) => ctx.fail('stage_filter_mismatch', message);

    if (inReviewOn !== undefined && stage === 'government_bills') {
      throw mismatch(
        "in_review_on applies only to stage: review_drafts — got stage: 'government_bills'.",
      );
    }
    if ((decidedFrom !== undefined || decidedTo !== undefined) && stage === 'review_drafts') {
      throw mismatch(
        `${decidedFrom !== undefined ? 'decided_from' : 'decided_to'} applies only to stage: government_bills — got stage: 'review_drafts'.`,
      );
    }
    const served = servePageSize(input.page_size);

    // A reversed window holds no dates — answer it here, since RIS's empty page for it reads as
    // a real zero-hit.
    const reversed = reversedWindowNotice([['decided_from', decidedFrom, 'decided_to', decidedTo]]);
    if (reversed !== undefined) {
      ctx.enrich.total(0);
      ctx.enrich({ page: input.page ?? 1, pageSize: served.pageSize ?? 20 });
      ctx.enrich.notice(joinNotices(served.notice, reversed));
      return { results: [] };
    }

    const phrase = foldQuery(query);
    const params: DraftsSearchParams = {
      stage,
      ...(phrase.query !== undefined && { query: phrase.query }),
      ...(title !== undefined && { title }),
      ...(ministry !== undefined && { ministry }),
      ...(inReviewOn !== undefined && { inReviewOn }),
      ...(decidedFrom !== undefined && { decidedFrom }),
      ...(decidedTo !== undefined && { decidedTo }),
      ...(input.changed_since !== undefined && { changedSince: input.changed_since }),
      ...(input.sort_by !== undefined && { sortBy: input.sort_by }),
      ...(input.sort_direction !== undefined && { sortDirection: input.sort_direction }),
      ...(input.page !== undefined && { page: input.page }),
      ...(served.pageSize !== undefined && { pageSize: served.pageSize }),
    };

    // Map request-builder and service failures onto this tool's declared contract so reason
    // + recovery reach the wire (neither carries them on its own).
    const budget: SharedSearchBudget = {};
    const result = await getRisService()
      .searchDrafts(params, ctx, budget)
      .catch((err: unknown) => {
        throw failMinistrySearchError(err, ctx);
      });
    const uncheckedFilterNotice = await rejectDroppedFilters<DraftsSearchParams>(
      {
        base: { stage },
        collection: stage,
        params,
        search: (request) => getRisService().searchDrafts(request, ctx, budget),
        total: result.total,
      },
      ctx,
    );
    ctx.log.info('Drafts search completed', {
      hits: result.hits.length,
      stage,
      total: result.total,
    });

    ctx.enrich.total(result.total);
    ctx.enrich({ page: result.page, pageSize: result.pageSize });
    if (result.total > (result.page - 1) * result.pageSize + result.hits.length) {
      ctx.enrich({ truncated: true });
    }

    let zeroHit: string | undefined;
    if (result.total === 0) {
      const fragments = [`0 ${stage} matched.`];
      if (ministry !== undefined) {
        fragments.push(
          "ministry must match a RIS ministry designation — abbreviations are expanded; the historical name at submission time counts ('BMDW', not today's successor). Table: ris_list_reference topic ministries.",
        );
      }
      if (inReviewOn !== undefined) {
        fragments.push(
          `No drafts in review on ${inReviewOn} matching the filters — drop in_review_on to search all drafts including closed reviews.`,
        );
      }
      zeroHit = fragments.join(' ');
    }
    const notice = joinNotices(
      served.notice,
      unusedSortDirectionNotice(input, SORT_VALUES),
      phrase.notice,
      result.total === 0 ? umlautHint({ query, title }) : undefined,
      zeroHit,
      uncheckedFilterNotice,
    );
    if (notice !== undefined) ctx.enrich.notice(notice);

    return { results: result.hits.map((hit) => toRecord(hit, stage)) };
  },

  // format() populates content[] — the markdown twin of structuredContent. Every output
  // field renders here; totals and paging ride the enrichment trailer. Every RIS string goes
  // through escapeMarkdownInline and every URL through markdownLink, so a CommonMark parse reads
  // back the structuredContent value. The heading holds only the line-free document number: a
  // title carries line breaks, which would end an ATX heading at its first line.
  format: (result) => {
    if (result.results.length === 0) {
      return [{ type: 'text', text: '_No pipeline documents on this page._' }];
    }
    const blocks = result.results.map((r) => {
      const document = escapeMarkdownInline(r.document_number);
      const lines = [`## ${document}`];
      const field = (label: string, value: string | undefined) => {
        if (value !== undefined) lines.push(`**${label}:** ${escapeMarkdownInline(value)}`);
      };
      field('Title', r.title);
      lines.push(`**Document:** ${document} (${r.stage})`);
      field('Short title', r.short_title);
      field('Abbreviation', r.abbreviation);
      field('Ministry', r.ministry);
      const dates: string[] = [];
      for (const [label, value] of [
        ['Review start', r.review_start],
        ['Review deadline', r.review_deadline],
        ['Decided', r.decided],
      ] as const) {
        if (value !== undefined) dates.push(`**${label}:** ${escapeMarkdownInline(value)}`);
      }
      if (dates.length > 0) lines.push(dates.join(' | '));
      field('Keywords', r.keywords);
      if (r.document_url !== undefined) {
        lines.push(`**RIS view:** ${markdownLink(r.document_url, r.document_url)}`);
      }
      const urls = renditionLinks(r.content_urls);
      if (urls.length > 0) lines.push(`**Text:** ${urls.join(' · ')}`);
      if (r.materials.length > 0) {
        // The list is format()'s own structure; each item's text is escaped.
        lines.push('**Materials:**');
        for (const { name, type, url } of r.materials) {
          lines.push(
            `- ${escapeMarkdownInline(name ?? type)} (${escapeMarkdownInline(type)}) — ${markdownLink(url, url)}`,
          );
        }
      }
      return lines.join('\n');
    });
    return [{ type: 'text', text: blocks.join('\n\n') }];
  },
});
