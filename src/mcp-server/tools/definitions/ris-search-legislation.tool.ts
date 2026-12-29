/**
 * @fileoverview ris_search_legislation — one search surface over Austrian consolidated
 * federal law (BrKons), consolidated state law (LrKons), municipal law (Gr), and English
 * translations of selected federal laws (Erv). `scope`, `municipality`, and `language`
 * route to the owning application; conditional filters are guarded locally before any
 * upstream call. The flagship behavior: `in_force_as_of` defaults to today (Austria) so
 * "what does the law say" questions never silently search all historical versions — the
 * applied date is echoed in enrichment.
 * @module mcp-server/tools/definitions/ris-search-legislation
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline, markdownLink } from '@cyanheads/mcp-ts-core/utils';

import { getServerConfig } from '@/config/server-config.js';
import {
  foldStateName,
  RIS_CHANGED_SINCE_INTERVALS,
  RIS_STATES,
} from '@/services/ris/reference/index.js';
import {
  type ChangedSinceCode,
  GR_CLIENT_FILTERED_STATES,
  GR_UNCOVERED_STATES,
  type LegislationApplication,
  type LegislationSearchParams,
  type RisStateCode,
} from '@/services/ris/request-builder.js';
import { getRisService, type SharedSearchBudget } from '@/services/ris/ris-service.js';
import { romanToArabic } from '@/services/ris/sub-provisions.js';
import type { RisHit } from '@/services/ris/types.js';

import { rejectDroppedFilters } from './_dropped-filters.js';
import {
  failSearchError,
  filterText,
  foldQuery,
  foldSectionPrefix,
  foldStateNames,
  type InferredSectionType,
  isoDateString,
  joinNotices,
  pageSizeParam,
  recordInputFold,
  renditionLinks,
  reversedWindowNotice,
  SORT_DIRECTION_DESCRIPTION,
  servePageSize,
  spellingNoticeTrailer,
  todayInAustria,
  umlautHint,
  unusedSortDirectionNotice,
} from './_shared.js';

const STATE_CODES = RIS_STATES.map((s) => s.code) as [RisStateCode, ...RisStateCode[]];
const STATE_CODE_SET = new Set<string>(STATE_CODES);
const STATE_BY_ELI_CODE = new Map<string, RisStateCode>(RIS_STATES.map((s) => [s.eliCode, s.code]));
const SCOPE_VALUES = ['federal', ...STATE_CODES] as ['federal', ...RisStateCode[]];
const CHANGED_SINCE_CODES = RIS_CHANGED_SINCE_INTERVALS.map((i) => i.code) as [
  ChangedSinceCode,
  ...ChangedSinceCode[],
];

/** States with no municipal norms in RIS (Gr) — answered locally with 0 hits. */
const GR_UNCOVERED = new Set<string>(GR_UNCOVERED_STATES);

/**
 * States carrying Gr norms where RIS returns HTTP 500 when `Bundesland` is sent — the builder
 * omits `Bundesland` and this tool filters returned hits by `metadata.state` / `GEMRE_<eliCode>_`.
 */
const GR_CLIENT_FILTERED = new Set<string>(GR_CLIENT_FILTERED_STATES);

/** Resolve a municipal-law (`Gr`) hit's Bundesland code from `metadata.state` or `GEMRE_<eliCode>_`. */
function hitStateCode(hit: RisHit): RisStateCode | undefined {
  if (hit.metadata.controller === 'Gemeinden' && hit.metadata.state !== undefined) {
    const folded = foldStateName(hit.metadata.state, STATE_CODE_SET);
    if (typeof folded === 'string' && STATE_CODE_SET.has(folded)) {
      return folded as RisStateCode;
    }
  }
  const eliCode = /^GEMRE_([A-Za-z]{2})_/u.exec(hit.documentNumber)?.[1]?.toUpperCase();
  return eliCode !== undefined ? STATE_BY_ELI_CODE.get(eliCode) : undefined;
}

/** Heuristic: the query/title looks like a legal citation (§ / gazette number / GZ shape). */
const CITATION_SHAPE =
  /§|\b(?:bgbl|lgbl|rgbl|stgbl|gbl[öo]|vfslg|vwslg)\b|\b\d{1,4}\/\d{2,4}\b|\b\d{4}-\d\.\d{3}\.\d{3}\b/iu;

/** RIS can answer reversed bounds with either endpoint or unrelated suffixes. */
function reversedSectionNotice(
  from: string | undefined,
  to: string | undefined,
): string | undefined {
  if (from === undefined || to === undefined) return;
  const section = /^(\d+)([A-Za-z]?)$/u;
  const lower = section.exec(from.trim());
  const upper = section.exec(to.trim());
  if (!lower || !upper) return;
  // Compare decimal strings by length, then lexically, without rounding large identifiers.
  const a = lower[0].replace(/^0+|[A-Za-z]$/gu, '');
  const b = upper[0].replace(/^0+|[A-Za-z]$/gu, '');
  if (a.length < b.length || (a.length === b.length && a < b)) return;
  if (a === b && lower[0].slice(-1).toLowerCase() <= upper[0].slice(-1).toLowerCase()) return;
  return `section_from ${lower[0]} is after section_to ${upper[0]} — the section range is reversed, so RIS was not queried. Retry with section_from ${upper[0]}, section_to ${lower[0]}.`;
}

/** The `sort_by` values, named again by the notice for a `sort_direction` sent without one. */
const SORT_VALUES = ['section', 'in_force_date'] as const;

const ContentUrlsSchema = z
  .object({
    xml: z.string().optional().describe('XML rendition URL (RIS Nutzdaten schema).'),
    html: z.string().optional().describe('HTML rendition URL.'),
    pdf: z.string().optional().describe('PDF rendition URL.'),
    rtf: z.string().optional().describe('RTF rendition URL.'),
  })
  .describe('Rendition URLs of the main document. Municipal and translation hits may be sparse.');

/**
 * Provenance of an English translation. Grouped rather than flattened: both fields belong
 * to the Erv arm alone, and `source`/`author` at the top level of a legislation record would
 * read as the record's own gazette source and author rather than the translation's.
 */
const TranslationSchema = z
  .object({
    source: z
      .string()
      .optional()
      .describe(
        'Which German version this translation renders, as RIS states it — the originating gazette, the last amendment applied, and the date of the version, one per line.',
      ),
    author: z
      .string()
      .optional()
      .describe('Body that produced the translation, e.g. "Federal Chancellery".'),
  })
  .describe(
    'Provenance of an unofficial English translation. Present only on Erv records (language: english), which carry no in_force_from, promulgation, or eli of their own — this is the only statement of which German version the text corresponds to, and how old it is.',
  );

export const LegislationRecordSchema = z
  .object({
    document_number: z
      .string()
      .describe(
        'Technical RIS document number (e.g. NOR40262691, GEMRE_WI_…, ERV_1999_1_165) — pass together with application to ris_get_document.',
      ),
    application: z
      .string()
      .describe(
        'RIS application the record belongs to: BrKons (federal), LrKons (state), Gr (municipal), or Erv (English translation).',
      ),
    title: z.string().optional().describe('Full document title, HTML markup stripped.'),
    short_title: z.string().optional().describe('Short title (Kurztitel), where assigned.'),
    abbreviation: z
      .string()
      .optional()
      .describe('Official abbreviation, where the record carries one.'),
    section_label: z
      .string()
      .optional()
      .describe('§ / Artikel / Anlage label of this document (ArtikelParagraphAnlage).'),
    law_id: z
      .string()
      .optional()
      .describe(
        'Law-level grouping key (Gesetzesnummer) — filter by law_id to fetch every section of the same law.',
      ),
    law_url: z
      .string()
      .optional()
      .describe('RIS web view of the whole law (GesamteRechtsvorschriftUrl) — for humans.'),
    in_force_from: z
      .string()
      .optional()
      .describe('Date this version entered force (Inkrafttretensdatum).'),
    in_force_until: z
      .string()
      .optional()
      .describe(
        'Last day this version is in force (Ausserkrafttretensdatum). Absent when RIS records no end date, which does not mean the version is in force now: it can start in the future. RIS writes 9000-01-01 for a date still awaiting an event. The version is in force on date D when in_force_from ≤ D and in_force_until is absent or ≥ D.',
      ),
    beachte: z
      .string()
      .optional()
      .describe(
        'RIS applicability note. It can limit the scope of this version or say it has no effect. Read it before quoting the provision as current law.',
      ),
    promulgation: z
      .string()
      .optional()
      .describe(
        'Promulgation reference (Kundmachungsorgan), e.g. "BGBl. I Nr. 165/1999 zuletzt geändert durch BGBl. I Nr. 70/2024" — the join of original_gazette, latest_change_relation, and latest_change_gazette on consolidated law.',
      ),
    original_gazette: z
      .string()
      .optional()
      .describe(
        'Gazette that first promulgated the law (Stammnorm), organ and number in RIS’s spelling, e.g. "BGBl. I Nr. 165/1999", "LGBl Nr 27/2022". Pass it to ris_lookup_citation for the gazette entry: a BGBl., RGBl., or StGBl. cite resolves as written, as does a state gazette whose organ carries its Bundesland ("LGBlNÖ Nr. 72/2016", "LGBlBgld. Nr. 3/1976"); a plain LGBl. cite needs state set to the record’s Bundesland; other organs RIS records (dRGBl., GZ, VBl. Tirol, ABl., GVBlTirVbg., Niederösterreich’s systematic LGBl. 6075-1) do not resolve there. Consolidated federal and state law only.',
      ),
    latest_change_gazette: z
      .string()
      .optional()
      .describe(
        'Gazette of the latest change to this version of this provision (Novelle) — not of the whole law — organ and number in RIS’s spelling, e.g. "BGBl. I Nr. 70/2024". latest_change_relation says what it did. Pass it to ris_lookup_citation for the gazette entry that made the change: a BGBl., RGBl., or StGBl. cite resolves as written, as does a state gazette whose organ carries its Bundesland ("LGBlNÖ Nr. 72/2016"); a plain LGBl. cite needs state set to the record’s Bundesland; other organs do not resolve there. Absent when RIS records no change.',
      ),
    latest_change_relation: z
      .string()
      .optional()
      .describe(
        'What latest_change_gazette did to this version, verbatim from RIS: "zuletzt geändert durch" (last amended by), "aufgehoben durch" (repealed by), or "wiederverlautbart durch" (republished by). Absent when RIS records none.',
      ),
    type: z
      .string()
      .optional()
      .describe('Norm type code (BG, V, K, …) — glossary: ris_list_reference topic law_types.'),
    indexes: z
      .array(z.string().describe('One Systematik index entry, e.g. "10/10 Datenschutz".'))
      .describe('Systematik classification entries (Index). Empty when unclassified.'),
    keywords: z
      .string()
      .optional()
      .describe('Keywords (Schlagworte), where present (consolidated federal and state law).'),
    eli: z
      .string()
      .optional()
      .describe(
        'European Legislation Identifier of this provision, where RIS assigns one (consolidated federal and state law). Pass it to ris_get_document as document_url to read the provision.',
      ),
    celex_references: z
      .array(z.string().describe('One CELEX number of a transposed EU act.'))
      .describe(
        'CELEX numbers parsed from the record — the EU-transposition hook for eur-lex chaining. Empty when none.',
      ),
    municipality: z
      .string()
      .optional()
      .describe('Municipality the norm belongs to (municipal law only).'),
    translation: TranslationSchema.optional(),
    content_urls: ContentUrlsSchema,
  })
  .describe('One consolidated-law document — one § / Artikel / Anlage — or one translation.');

export type LegislationRecord = z.infer<typeof LegislationRecordSchema>;

/** Pick the four core rendition URLs off a normalized hit. */
function pickContentUrls(hit: RisHit): LegislationRecord['content_urls'] {
  const { html, pdf, rtf, xml } = hit.contentUrls;
  return {
    ...(xml !== undefined && { xml }),
    ...(html !== undefined && { html }),
    ...(pdf !== undefined && { pdf }),
    ...(rtf !== undefined && { rtf }),
  };
}

/**
 * Translation provenance of an Erv hit, or `undefined` for the German corpus. Erv records
 * arrive under the Bundesrecht controller; no other application populates either field.
 */
function pickTranslation(md: RisHit['metadata']): LegislationRecord['translation'] {
  if (md.controller !== 'Bundesrecht') return;
  const translation = {
    ...(md.source !== undefined && { source: md.source }),
    ...(md.author !== undefined && { author: md.author }),
  };
  return Object.keys(translation).length > 0 ? translation : undefined;
}

/** Map a normalized RIS hit to the tool's record shape. */
export function toRecord(
  hit: RisHit,
  fallbackApplication: LegislationApplication,
): LegislationRecord {
  const base: LegislationRecord = {
    application: hit.application ?? fallbackApplication,
    celex_references: [],
    content_urls: pickContentUrls(hit),
    document_number: hit.documentNumber,
    indexes: [],
  };
  const md = hit.metadata;
  const translation = pickTranslation(md);
  if (md.controller === 'Bundesrecht' || md.controller === 'Landesrecht') {
    return {
      ...base,
      ...(md.abbreviation !== undefined && { abbreviation: md.abbreviation }),
      ...(md.beachte !== undefined && { beachte: md.beachte }),
      celex_references: [...md.celexReferences],
      ...(md.eli !== undefined && { eli: md.eli }),
      ...(md.inForceFrom !== undefined && { in_force_from: md.inForceFrom }),
      ...(md.inForceUntil !== undefined && { in_force_until: md.inForceUntil }),
      indexes: [...md.indexes],
      ...(md.keywords !== undefined && { keywords: md.keywords }),
      ...(md.latestChangeGazette !== undefined && {
        latest_change_gazette: md.latestChangeGazette,
      }),
      ...(md.latestChangeRelation !== undefined && {
        latest_change_relation: md.latestChangeRelation,
      }),
      ...(md.lawId !== undefined && { law_id: md.lawId }),
      ...(md.lawUrl !== undefined && { law_url: md.lawUrl }),
      ...(md.originalGazette !== undefined && { original_gazette: md.originalGazette }),
      ...(md.promulgation !== undefined && { promulgation: md.promulgation }),
      ...(md.sectionLabel !== undefined && { section_label: md.sectionLabel }),
      ...(md.shortTitle !== undefined && { short_title: md.shortTitle }),
      ...(md.title !== undefined && { title: md.title }),
      ...(translation !== undefined && { translation }),
      ...(md.normType !== undefined && { type: md.normType }),
    };
  }
  if (md.controller === 'Gemeinden') {
    return {
      ...base,
      ...(md.abbreviation !== undefined && { abbreviation: md.abbreviation }),
      ...(md.inForceFrom !== undefined && { in_force_from: md.inForceFrom }),
      indexes: [...md.indexes],
      ...(md.municipality !== undefined && { municipality: md.municipality }),
      ...(md.shortTitle !== undefined && { short_title: md.shortTitle }),
      ...(md.title !== undefined && { title: md.title }),
      ...(md.normType !== undefined && { type: md.normType }),
    };
  }
  return base;
}

/**
 * The two undated sides of a force window. RIS reads a missing Inkrafttretensdatum as the
 * earliest date and a missing Ausserkrafttretensdatum as the latest, so a window left open
 * toward that side — `entered_force_to` alone, `left_force_from` alone — keeps every version
 * with no date there (#98); the counterpart bound excludes them.
 */
const OPEN_SIDES = {
  end: {
    bound: 'left_force_to',
    date: 'end date',
    field: 'in_force_until',
    set: 'left_force_from',
    verb: 'left',
  },
  entry: {
    bound: 'entered_force_from',
    date: 'entry-into-force date',
    field: 'in_force_from',
    set: 'entered_force_to',
    verb: 'entered',
  },
} as const;

/**
 * Disclose the rows on the page with no date on a window's open side. Requests, totals, and
 * paging stay as RIS served them — dropping rows would break `page` and `totalCount`.
 * Undefined when every row carries the date.
 */
function openSideNotice(
  results: readonly LegislationRecord[],
  side: (typeof OPEN_SIDES)[keyof typeof OPEN_SIDES],
): string | undefined {
  const undated = results.filter((r) => r[side.field] === undefined).length;
  if (undated === 0) return;
  return `${undated} of ${results.length} on this page ${undated === 1 ? 'has' : 'have'} no ${side.field} — without ${side.bound}, RIS returns all versions with no recorded ${side.date} for ${side.set}, so totalCount counts them too. Add ${side.bound} to keep only versions that ${side.verb} force in the window.`;
}

export const risSearchLegislation = tool('ris_search_legislation', {
  title: 'Search Austrian Legislation',
  description:
    'Search Austrian consolidated law and English translations: federal law (scope: federal, the default), one Bundesland (scope: burgenland … wien), municipal law (municipality plus a state scope — selected norms in 7 Bundesländer; none from Burgenland or Tirol), or English translations of selected federal laws (language: english, federal only, ~138 documents). One document is one § / Artikel / Anlage; fetch a whole law by filtering law_id, or filter consolidated provisions by original/latest-change gazette via gazette_number and gazette_organ. German searches apply the version in force today in Austria by default and echo the applied date. Set in_force_as_of for another date or include_all_versions: true to override it and search every version. English translations reject in_force_as_of and ignore include_all_versions. Use an entered_force_* or left_force_* window for new-law and repeal tracking without either filter. query is full text (boolean UND/ODER/NICHT, or AND/OR/NOT on English translations; trailing-only * wildcard); title matches title, short title, and abbreviation ("DSG"). For a specific citation like "§ 6 DSG", ris_lookup_citation resolves it deterministically instead. Consolidated text is informational, not legally binding — the authentic gazette artifact lives in ris_search_gazette.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    query: filterText
      .optional()
      .describe(
        'Full-text search (Suchworte). Boolean operators UND/ODER/NICHT, or AND/OR/NOT with language: english (neither set works in the other language), parentheses, quoted phrases (paired typographic quotes such as „…“ and «…» in full text are searched as straight double quotes with a notice); wildcard * is trailing-only ("Datenschutz*", never "*schutz"). Syntax: ris_list_reference topic search_syntax. Omit to leave unfiltered ("" reads as omitted; whitespace-only values are rejected). Write umlauts as ä, ö or ü. RIS ignores letter case and treats ss and ß alike.',
      ),
    title: filterText
      .optional()
      .describe(
        'Title search (Titel) — matches title, short title, and official abbreviation ("ABGB", "DSG"). Phrase field: * allowed leading or trailing with ≥2 characters beside it. Omit to leave unfiltered ("" reads as omitted; whitespace-only values are rejected). Write umlauts as ä, ö or ü. RIS ignores letter case and treats ss and ß alike.',
      ),
    scope: foldStateNames(z.enum(SCOPE_VALUES).default('federal'), {
      definition: 'ris_search_legislation',
      field: 'scope',
    }).describe(
      'Jurisdiction: federal (default) searches consolidated federal law; a Bundesland searches that state’s consolidated law (or, with municipality set, its municipal law).',
    ),
    municipality: filterText
      .optional()
      .describe(
        'Municipality name for municipal law (e.g. "Graz" — RIS’s spelling, not "Stadt Graz"). Requires a state scope and supports query, title, in_force_as_of, and include_all_versions. Coverage is selected norms in 7 Bundesländer (no Burgenland/Tirol). Omit to search consolidated law ("" reads as omitted; whitespace-only values are rejected).',
      ),
    language: z
      .enum(['german', 'english'])
      .default('german')
      .describe(
        'german (default) searches the authoritative German corpus; english searches the ~138 unofficial English translations of selected federal laws (requires scope: federal; supports query and title). English translations have no version history: in_force_as_of is rejected and include_all_versions has no effect.',
      ),
    in_force_as_of: isoDateString
      .optional()
      .describe(
        'Return only the version in force on this date (YYYY-MM-DD). DEFAULTS TO TODAY in Austria — omitting it never searches all historical versions; opt into that with include_all_versions.',
      ),
    include_all_versions: z
      .boolean()
      .optional()
      .describe(
        'true searches every historical version (no in-force date filter). Overrides in_force_as_of and cannot be combined with force-window filters. Has no effect with language: english, whose translations have no version history.',
      ),
    entered_force_from: isoDateString
      .optional()
      .describe(
        'Provisions that entered force on/after this date (YYYY-MM-DD) — new-law tracking. Federal/state consolidated law only; mutually exclusive with in_force_as_of and include_all_versions.',
      ),
    entered_force_to: isoDateString
      .optional()
      .describe(
        'Provisions that entered force on/before this date (YYYY-MM-DD). Without entered_force_from, RIS also returns versions with no recorded entry-into-force date, which carry no in_force_from; set both bounds to exclude them.',
      ),
    left_force_from: isoDateString
      .optional()
      .describe(
        'Provisions that left force on/after this date (YYYY-MM-DD) — repeal tracking. Same exclusivity as entered_force_from. Without left_force_to, RIS also returns versions with no recorded end date, which carry no in_force_until; set both bounds to exclude them.',
      ),
    left_force_to: isoDateString
      .optional()
      .describe('Provisions that left force on/before this date (YYYY-MM-DD).'),
    section_from: filterText
      .optional()
      .describe(
        'Start of a § / Artikel / Anlage number range, bare digits with optional letter ("6", "1a") or — for Artikel — a canonical uppercase Roman numeral with optional lowercase letter suffix ("IV", "XIIIa"), converted to Arabic with a notice because RIS indexes Artikel under Arabic numbers (Anlage, Paragraph, Alle, and lowercase Roman stay as typed). Leading §/Paragraph/Art./Artikel/Anl./Anlage prefixes are stripped with a notice (and infer section_type when unset) unless RIS_FOLD_INPUT_SPELLINGS=false. Federal/state consolidated law only. Omit to leave unfiltered ("" reads as omitted; whitespace-only values are rejected).',
      ),
    section_to: filterText
      .optional()
      .describe(
        'End of the section range. Reversed decimal ranges (including single-letter suffixes) return an empty page with the swapped bounds without querying RIS. Equal to section_from for a single section; accepts the same leading prefixes as section_from. Omit to leave unfiltered ("" reads as omitted; whitespace-only values are rejected).',
      ),
    section_type: z
      .enum(['Alle', 'Artikel', 'Paragraph', 'Anlage'])
      .optional()
      .describe(
        'Which section kind the range addresses. Defaults to Paragraph when a section range is set (or the type inferred from stripped section_from/section_to prefixes when unset and consistent). Without section_from or section_to it is ignored, with a notice. Values: ris_list_reference topic section_types.',
      ),
    law_id: filterText
      .optional()
      .describe(
        'Law-level grouping key (Gesetzesnummer, e.g. 10001597 = DSG) — exact match; returns every section of that law. Federal/state consolidated law only. Omit to leave unfiltered ("" reads as omitted; whitespace-only values are rejected).',
      ),
    gazette_number: z
      .string()
      .regex(
        /^\d+(?:\/\d{4}|(?:\/\d+)?-\d+)$/u,
        'Expected "<number>/<YYYY>" (e.g. "98/2025") or a Niederösterreich systematic number (e.g. "6075-1", "8240/2-0") — omit the organ prefix.',
      )
      .optional()
      .describe(
        'Gazette number without organ prefix — standard "<number>/<YYYY>" (e.g. "98/2025", "72/2016") or Niederösterreich systematic number (e.g. "6075-1", "8240/2-0"). Matches provisions carrying that gazette as original_gazette or latest_change_gazette within in_force_as_of (today by default). Combine with gazette_organ to narrow by part (BGBl. I vs II). Federal/state consolidated law only.',
      ),
    gazette_organ: filterText
      .optional()
      .describe(
        'Promulgation organ (Kundmachungsorgan), usable alone or with gazette_number — matches original or latest-change gazette within in_force_as_of (today by default). Organ spelling varies across states (e.g. "BGBl. I Nr.", "BGBl. II Nr.", "LGBl. Nr.", "LGBl Nr", "LGBl.", "LGBlNÖ Nr."). Phrase field (* allowed leading or trailing with ≥2 characters). Federal/state consolidated law only. Omit to leave unfiltered ("" reads as omitted; whitespace-only values are rejected).',
      ),
    index: filterText
      .optional()
      .describe(
        'Systematik classification filter (e.g. "10/10 Datenschutz"). Federal/state consolidated law only. Omit to leave unfiltered ("" reads as omitted; whitespace-only values are rejected).',
      ),
    changed_since: z
      .enum(CHANGED_SINCE_CODES)
      .optional()
      .describe(
        'Coarse recency filter — documents changed in RIS within the interval. For exact windows and deletions use ris_track_changes.',
      ),
    sort_by: z
      .enum(SORT_VALUES)
      .optional()
      .describe(
        'Sort column: section (§/Artikel/Anlage label) or in_force_date. Default: upstream order. Federal/state consolidated law only.',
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
      .array(LegislationRecordSchema)
      .describe('Matching documents for the requested page. Totals and paging in enrichment.'),
  }),
  enrichment: {
    totalCount: z.number().describe('Total matching documents across all pages.'),
    page: z.number().describe('1-based page number RIS served.'),
    pageSize: z.number().describe('Page size RIS applied.'),
    truncated: z
      .boolean()
      .optional()
      .describe('Present and true when more pages exist beyond this one — raise page to continue.'),
    appliedInForceAsOf: z
      .string()
      .optional()
      .describe(
        'The in-force date the server actually applied (defaulted to today in Austria when omitted). Absent when include_all_versions, a force-window, or language: english searched without a date filter.',
      ),
    notice: z
      .string()
      .optional()
      .describe(
        'The served page size when it differs from page_size; then any in_force_as_of date ignored because include_all_versions is true; then, when section_type came without section_from or section_to, that it was ignored; then, when sort_direction came without sort_by, that it was ignored and the sort_by values to use; then any section_from/section_to prefix stripping (naming only stripped values and inferred or defaulted section_type); then any Roman-to-Arabic conversion on Artikel section bounds; then, under a force window open on one side (entered_force_to without entered_force_from, left_force_from without left_force_to), how many rows on this page have no date on that side and the bound that excludes them; then municipal-law cross-state filtering for Oberösterreich/Vorarlberg (where Bundesland cannot be sent upstream) or local coverage answers for Burgenland/Tirol; then zero-hit guidance — the likely cause and the concrete next call; or, when the check of a filter made only of symbols could not finish, that RIS may have dropped it. A reversed section range returns an empty page with the swapped bounds without a RIS request. A reversed force window (entered_force_from later than entered_force_to, or left_force_from later than left_force_to) is answered without a RIS request: 0 documents, and the swapped bounds to retry with in place of the guidance.',
      ),
  },
  enrichmentTrailer: { notice: spellingNoticeTrailer },
  errors: [
    {
      reason: 'scope_filter_mismatch',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A filter was combined with a scope, municipality, or language that does not support it, or a force window was combined with in_force_as_of or include_all_versions: true — rejected locally before any upstream call; the message names the offending pair.',
      recovery:
        'Drop the named filter or adjust scope: municipality needs a state scope and supports query, title, in_force_as_of, and include_all_versions. English translations support query and title under scope: federal, reject in_force_as_of, and ignore include_all_versions. For German searches, include_all_versions overrides in_force_as_of. Use a force window without either filter.',
    },
    {
      reason: 'invalid_query',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A page past the last page of results; or RIS dropping a text filter whose value holds no Latin letter or digit 0–9, such as "!!!", which leaves the search unfiltered by it — the message names the field; or RIS rejecting a parameter value in-band — the Client error message is passed through verbatim, in German. It names the invalid element and its valid values, except for a page past the end, which names no parameter at all. Unsupported filter combinations are caught earlier as scope_filter_mismatch.',
      recovery:
        'For a page past the end, request a lower page, starting from 1. Otherwise correct the parameter named in the message. Ground valid codes with ris_list_reference (topic: states, section_types, changed_since_intervals, or search_syntax).',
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
      entered_force_from: enteredForceFrom,
      entered_force_to: enteredForceTo,
      gazette_number: gazetteNumber,
      gazette_organ: gazetteOrgan,
      in_force_as_of: explicitAsOf,
      index,
      language,
      law_id: lawId,
      left_force_from: leftForceFrom,
      left_force_to: leftForceTo,
      municipality,
      query,
      scope,
      section_from: sectionFrom,
      section_to: sectionTo,
      title,
    } = input;
    const includeAllVersions = input.include_all_versions === true;

    const fail = (message: string) => ctx.fail('scope_filter_mismatch', message);

    if (language === 'english' && scope !== 'federal') {
      throw fail(
        `language: 'english' is served by the federal Erv application — got scope: '${scope}'.`,
      );
    }
    if (municipality !== undefined && scope === 'federal') {
      throw fail(
        `municipality ("${municipality}") requires a state scope — got scope: 'federal'. Set scope to the municipality's Bundesland.`,
      );
    }

    const application: LegislationApplication =
      language === 'english'
        ? 'Erv'
        : municipality !== undefined
          ? 'Gr'
          : scope === 'federal'
            ? 'BrKons'
            : 'LrKons';

    const consolidatedOnly: readonly [name: string, value: unknown][] = [
      ['section_from', sectionFrom],
      ['section_to', sectionTo],
      ['section_type', input.section_type],
      ['law_id', lawId],
      ['gazette_number', gazetteNumber],
      ['gazette_organ', gazetteOrgan],
      ['index', index],
      ['entered_force_from', enteredForceFrom],
      ['entered_force_to', enteredForceTo],
      ['left_force_from', leftForceFrom],
      ['left_force_to', leftForceTo],
      ['sort_by', input.sort_by],
      ['sort_direction', input.sort_direction],
    ];
    if (application === 'Gr' || application === 'Erv') {
      const offending = consolidatedOnly.find(([, value]) => value !== undefined);
      if (offending) {
        throw fail(
          application === 'Gr'
            ? `${offending[0]} cannot be combined with municipality ("${municipality}") — municipal law supports query, title, and in_force_as_of only.`
            : `${offending[0]} cannot be combined with language: 'english' — English translations support query and title only.`,
        );
      }
      if (application === 'Erv' && explicitAsOf !== undefined) {
        throw fail(
          `in_force_as_of cannot be combined with language: 'english' — English translations carry no version dates and support query and title only.`,
        );
      }
    }

    const windowParam =
      enteredForceFrom !== undefined
        ? 'entered_force_from'
        : enteredForceTo !== undefined
          ? 'entered_force_to'
          : leftForceFrom !== undefined
            ? 'left_force_from'
            : leftForceTo !== undefined
              ? 'left_force_to'
              : undefined;
    if (windowParam !== undefined && (explicitAsOf !== undefined || includeAllVersions)) {
      throw fail(
        `${windowParam} cannot be combined with ${includeAllVersions ? 'include_all_versions' : 'in_force_as_of'}. Use a force window without either filter.`,
      );
    }

    const appliedInForceAsOf =
      application === 'Erv' || includeAllVersions || windowParam !== undefined
        ? undefined
        : (explicitAsOf ?? todayInAustria());
    const versionOverrideNotice =
      includeAllVersions && explicitAsOf !== undefined
        ? `Ignored in_force_as_of (${explicitAsOf}) because include_all_versions searches every version.`
        : undefined;
    const served = servePageSize(input.page_size);

    // Two calls are answered here with an empty page instead of a RIS request: Burgenland and
    // Tirol carry no municipal norms in RIS (sending Bundesland returns HTTP 500), and a reversed
    // force window holds no dates (RIS's empty page for it reads as a real zero-hit).
    const localAnswer =
      application === 'Gr' && GR_UNCOVERED.has(scope)
        ? '0 documents matched. Municipal law (Gr) in RIS covers selected norms in 7 Bundesländer (Kärnten, Niederösterreich, Oberösterreich, Salzburg, Steiermark, Vorarlberg, Wien) — Burgenland and Tirol carry no municipal norms in RIS, so RIS was not queried. Coverage: ris_list_reference topic applications.'
        : reversedWindowNotice([
            ['entered_force_from', enteredForceFrom, 'entered_force_to', enteredForceTo],
            ['left_force_from', leftForceFrom, 'left_force_to', leftForceTo],
          ]);
    if (localAnswer !== undefined) {
      ctx.enrich.total(0);
      ctx.enrich({ page: input.page ?? 1, pageSize: served.pageSize ?? 20 });
      ctx.enrich.notice(joinNotices(served.notice, versionOverrideNotice, localAnswer));
      return { results: [] };
    }

    let effectiveSectionFrom = sectionFrom;
    let effectiveSectionTo = sectionTo;
    let effectiveSectionType = input.section_type;
    let sectionFoldNotice: string | undefined;
    let fromFold: ReturnType<typeof foldSectionPrefix>;
    let toFold: ReturnType<typeof foldSectionPrefix>;
    let inferredDisagreement: readonly InferredSectionType[] | undefined;

    if (getServerConfig().foldInputSpellings) {
      fromFold = sectionFrom !== undefined ? foldSectionPrefix(sectionFrom) : undefined;
      toFold = sectionTo !== undefined ? foldSectionPrefix(sectionTo) : undefined;
      if (fromFold !== undefined) {
        effectiveSectionFrom = fromFold.value;
        recordInputFold(
          { definition: 'ris_search_legislation', field: 'section_from' },
          fromFold.value,
          'in handler',
        );
      }
      if (toFold !== undefined) {
        effectiveSectionTo = toFold.value;
        recordInputFold(
          { definition: 'ris_search_legislation', field: 'section_to' },
          toFold.value,
          'in handler',
        );
      }
      if ((fromFold !== undefined || toFold !== undefined) && input.section_type === undefined) {
        const inferredTypes = [
          ...new Set<InferredSectionType>([
            ...(fromFold !== undefined ? [fromFold.inferredType] : []),
            ...(toFold !== undefined ? [toFold.inferredType] : []),
          ]),
        ];
        if (inferredTypes.length === 1) effectiveSectionType = inferredTypes[0];
        else inferredDisagreement = inferredTypes;
      }
    }

    let romanSectionNotice: string | undefined;
    if (effectiveSectionType === 'Artikel') {
      const fromTrimmed = effectiveSectionFrom?.trim();
      const toTrimmed = effectiveSectionTo?.trim();
      const fromRoman = fromTrimmed !== undefined ? romanToArabic(fromTrimmed) : undefined;
      const toRoman = toTrimmed !== undefined ? romanToArabic(toTrimmed) : undefined;
      const converted: string[] = [];
      if (fromRoman !== undefined && fromTrimmed !== undefined) {
        converted.push(`section_from ${fromTrimmed} → "${fromRoman}"`);
        effectiveSectionFrom = fromRoman;
      }
      if (toRoman !== undefined && toTrimmed !== undefined) {
        converted.push(`section_to ${toTrimmed} → "${toRoman}"`);
        effectiveSectionTo = toRoman;
      }
      if (converted.length > 0) {
        romanSectionNotice = `Converted Roman Artikel to Arabic: ${converted.join(', ')} (RIS indexes Artikel under Arabic numbers).`;
      }
    }

    if (fromFold !== undefined || toFold !== undefined) {
      const strippedFields = [
        ...(fromFold !== undefined ? [`section_from "${effectiveSectionFrom}"`] : []),
        ...(toFold !== undefined ? [`section_to "${effectiveSectionTo}"`] : []),
      ].join(', ');
      if (input.section_type === undefined) {
        if (inferredDisagreement === undefined) {
          sectionFoldNotice = `Stripped section prefix: searched ${strippedFields} with section_type ${effectiveSectionType} (RIS expects bare section numbers).`;
        } else {
          sectionFoldNotice = `Stripped section prefix: searched ${strippedFields}; prefixes disagreed (${inferredDisagreement.join(' vs ')}), so section_type defaulted to Paragraph — set section_type explicitly to choose one.`;
        }
      } else {
        sectionFoldNotice = `Stripped section prefix: searched ${strippedFields} (RIS expects bare section numbers).`;
      }
    }

    const reversed = reversedSectionNotice(effectiveSectionFrom, effectiveSectionTo);
    if (reversed !== undefined) {
      ctx.enrich.total(0);
      ctx.enrich({ page: input.page ?? 1, pageSize: served.pageSize ?? 20 });
      ctx.enrich.notice(
        joinNotices(served.notice, versionOverrideNotice, romanSectionNotice, reversed),
      );
      return { results: [] };
    }

    const phrase = foldQuery(query);
    const params: LegislationSearchParams = {
      application,
      ...(phrase.query !== undefined && { query: phrase.query }),
      ...(title !== undefined && { title }),
      ...(scope !== 'federal' && { state: scope }),
      ...(municipality !== undefined && { municipality }),
      ...(appliedInForceAsOf !== undefined && { inForceAsOf: appliedInForceAsOf }),
      ...(enteredForceFrom !== undefined && { enteredForceFrom }),
      ...(enteredForceTo !== undefined && { enteredForceTo }),
      ...(leftForceFrom !== undefined && { leftForceFrom }),
      ...(leftForceTo !== undefined && { leftForceTo }),
      ...(effectiveSectionFrom !== undefined && { sectionFrom: effectiveSectionFrom }),
      ...(effectiveSectionTo !== undefined && { sectionTo: effectiveSectionTo }),
      ...(effectiveSectionType !== undefined && { sectionType: effectiveSectionType }),
      ...(lawId !== undefined && { lawId }),
      ...(gazetteNumber !== undefined && { gazetteNumber }),
      ...(gazetteOrgan !== undefined && { gazetteOrgan }),
      ...(index !== undefined && { index }),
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
      .searchLegislation(params, ctx, budget)
      .catch((err: unknown) => {
        throw failSearchError(err, ctx);
      });
    const uncheckedFilterNotice = await rejectDroppedFilters<LegislationSearchParams>(
      {
        base: { application },
        collection: application,
        not: application === 'Erv' ? 'NOT' : 'NICHT',
        params,
        search: (request) => getRisService().searchLegislation(request, ctx, budget),
        // "*" asks for every municipality; without the field the call searches state law.
        selector: 'municipality',
        total: result.total,
      },
      ctx,
    );

    let keptHits = result.hits;
    let effectiveTotal = result.total;
    let crossStateNotice: string | undefined;
    let crossStateEmptied = false;

    if (application === 'Gr' && GR_CLIENT_FILTERED.has(scope) && result.hits.length > 0) {
      const matching: RisHit[] = [];
      const droppedStateSet = new Set<RisStateCode>();
      let droppedCount = 0;
      for (const hit of result.hits) {
        const state = hitStateCode(hit);
        if (state === scope) {
          matching.push(hit);
        } else {
          droppedCount += 1;
          if (state !== undefined) droppedStateSet.add(state);
        }
      }
      if (droppedCount > 0) {
        keptHits = matching;
        const droppedStates = [...droppedStateSet].sort();
        const verb = droppedCount === 1 ? 'was' : 'were';
        const singlePage = result.total <= result.pageSize;
        const hasWildcard = municipality?.includes('*') === true;
        if (matching.length === 0 && result.page === 1 && (!hasWildcard || singlePage)) {
          effectiveTotal = 0;
          crossStateEmptied = true;
          crossStateNotice =
            droppedStates.length > 0
              ? `0 documents matched in ${scope}. RIS returned ${result.total} municipal-law ${result.total === 1 ? 'document' : 'documents'} for ${droppedStates.join(', ')} — retry with scope: ${droppedStates.join(' or ')} (Bundesland cannot be sent upstream for ${scope}, so cross-state hits were filtered out).`
              : `0 documents matched in ${scope} — ${droppedCount} of ${result.hits.length} on this page could not be verified as belonging to ${scope} and ${verb} filtered out.`;
        } else {
          crossStateNotice =
            droppedStates.length > 0
              ? `${droppedCount} of ${result.hits.length} on this page belonged to ${droppedStates.join(', ')} and ${verb} filtered off the page — Bundesland cannot be sent upstream for ${scope}, so totalCount (${result.total}) counts all states.`
              : `${droppedCount} of ${result.hits.length} on this page could not be verified as ${scope} and ${verb} filtered off the page — Bundesland cannot be sent upstream for ${scope}, so totalCount (${result.total}) counts all states.`;
        }
      }
    }

    ctx.log.info('Legislation search completed', {
      application,
      hits: keptHits.length,
      total: effectiveTotal,
    });

    ctx.enrich.total(effectiveTotal);
    ctx.enrich({ page: result.page, pageSize: result.pageSize });
    if (
      !crossStateEmptied &&
      result.total > (result.page - 1) * result.pageSize + result.hits.length
    ) {
      ctx.enrich({ truncated: true });
    }
    if (appliedInForceAsOf !== undefined) ctx.enrich({ appliedInForceAsOf });

    let zeroHit: string | undefined;
    if (effectiveTotal === 0 && !crossStateEmptied) {
      const fragments = ['0 documents matched.'];
      if (appliedInForceAsOf !== undefined) {
        fragments.push(
          `Only versions in force on ${appliedInForceAsOf} were searched — a repealed or not-yet-enacted provision returns nothing. Set include_all_versions: true to search all historical versions.`,
        );
      }
      if (query !== undefined) {
        fragments.push(
          `query wildcards are trailing-only ('Datenschutz*', never '*schutz'); boolean operators are ${language === 'english' ? 'AND/OR/NOT (UND/ODER/NICHT' : 'UND/ODER/NICHT (AND/OR/NOT'} are not operators here). Syntax reference: ris_list_reference topic search_syntax.`,
        );
      }
      if (title !== undefined) {
        fragments.push(
          "title matches title, short title, and abbreviation — try the official abbreviation ('DSG') with a trailing *, or the full title of a name the courts shorten ('Privatstiftungsgesetz' for 'PrivatstiftungsG').",
        );
      }
      if (municipality !== undefined) {
        fragments.push(
          "Municipal coverage is selected norms in 7 Bundesländer (no Burgenland/Tirol) — coverage: ris_list_reference topic applications. The municipality name must match RIS's spelling ('Graz', not 'Stadt Graz').",
        );
      }
      if (language === 'english') {
        fragments.push(
          'Erv holds ~138 selected translations only — absence means untranslated, not nonexistent. Search the German original instead (language: german).',
        );
      }
      if ([query, title].some((text) => text !== undefined && CITATION_SHAPE.test(text))) {
        fragments.push(
          'For a specific citation, ris_lookup_citation resolves it deterministically instead of keyword search.',
        );
      }
      zeroHit = fragments.join(' ');
    }
    const results = keptHits.map((hit) => toRecord(hit, application));
    // Alle asks for every section kind, which is what a search without a range returns.
    const unusedSectionType =
      input.section_type !== undefined &&
      input.section_type !== 'Alle' &&
      sectionFrom === undefined &&
      sectionTo === undefined
        ? `Ignored section_type (${input.section_type}) because it applies only to a section range — set section_from or section_to.`
        : undefined;
    const notice = joinNotices(
      served.notice,
      versionOverrideNotice,
      unusedSectionType,
      unusedSortDirectionNotice(input, SORT_VALUES),
      sectionFoldNotice,
      romanSectionNotice,
      enteredForceTo !== undefined && enteredForceFrom === undefined
        ? openSideNotice(results, OPEN_SIDES.entry)
        : undefined,
      leftForceFrom !== undefined && leftForceTo === undefined
        ? openSideNotice(results, OPEN_SIDES.end)
        : undefined,
      crossStateNotice,
      phrase.notice,
      result.total === 0 ? umlautHint({ query, title }) : undefined,
      zeroHit,
      uncheckedFilterNotice,
    );
    if (notice !== undefined) ctx.enrich.notice(notice);

    return { results };
  },

  // format() populates content[] — the markdown twin of structuredContent. Every output
  // field renders here; totals, paging, and notices ride the enrichment trailer. RIS strings go
  // through escapeMarkdownInline and URLs through markdownLink, so a CommonMark parse reads back
  // the structuredContent value; the heading holds the line-free document number, since a
  // consolidated title spans lines (its `StF:` line) and a heading ends at its first.
  format: (result) => {
    if (result.results.length === 0) {
      return [{ type: 'text', text: '_No documents on this page._' }];
    }
    const esc = escapeMarkdownInline;
    const blocks = result.results.map((r) => {
      const lines = [`## ${esc(r.document_number)}`];
      if (r.title !== undefined) lines.push(`**Title:** ${esc(r.title)}`);
      lines.push(`**Document:** ${esc(r.document_number)} (${esc(r.application)})`);
      const identity: string[] = [];
      if (r.short_title !== undefined) identity.push(`**Short title:** ${esc(r.short_title)}`);
      if (r.abbreviation !== undefined) identity.push(`**Abbreviation:** ${esc(r.abbreviation)}`);
      if (r.section_label !== undefined) identity.push(`**Section:** ${esc(r.section_label)}`);
      if (r.type !== undefined) identity.push(`**Type:** ${esc(r.type)}`);
      if (identity.length > 0) lines.push(identity.join(' | '));
      if (r.law_id !== undefined || r.law_url !== undefined) {
        const law = [
          ...(r.law_id !== undefined ? [`id ${esc(r.law_id)}`] : []),
          ...(r.law_url !== undefined ? [markdownLink(r.law_url, r.law_url)] : []),
        ];
        lines.push(`**Law:** ${law.join(' — ')}`);
      }
      if (r.in_force_from !== undefined || r.in_force_until !== undefined) {
        const from = r.in_force_from !== undefined ? esc(r.in_force_from) : 'unknown';
        const until = r.in_force_until !== undefined ? esc(r.in_force_until) : 'no end date';
        lines.push(`**In force:** ${from} → ${until}`);
      }
      if (r.beachte !== undefined) lines.push(`**Beachte:** ${esc(r.beachte)}`);
      if (r.promulgation !== undefined) lines.push(`**Promulgated:** ${esc(r.promulgation)}`);
      if (r.original_gazette !== undefined) {
        lines.push(`**Original gazette:** ${esc(r.original_gazette)}`);
      }
      const latestChange: string[] = [];
      if (r.latest_change_relation !== undefined) latestChange.push(esc(r.latest_change_relation));
      if (r.latest_change_gazette !== undefined) latestChange.push(esc(r.latest_change_gazette));
      if (latestChange.length > 0) lines.push(`**Latest change:** ${latestChange.join(' ')}`);
      if (r.municipality !== undefined) lines.push(`**Municipality:** ${esc(r.municipality)}`);
      if (r.translation !== undefined) {
        if (r.translation.source !== undefined) {
          lines.push(`**Translation of:** ${esc(r.translation.source)}`);
        }
        if (r.translation.author !== undefined) {
          lines.push(`**Translated by:** ${esc(r.translation.author)}`);
        }
      }
      if (r.indexes.length > 0) lines.push(`**Index:** ${r.indexes.map(esc).join('; ')}`);
      if (r.keywords !== undefined) lines.push(`**Keywords:** ${esc(r.keywords)}`);
      if (r.eli !== undefined) lines.push(`**ELI:** ${markdownLink(r.eli, r.eli)}`);
      if (r.celex_references.length > 0) {
        lines.push(`**CELEX:** ${r.celex_references.map(esc).join(', ')}`);
      }
      const urls = renditionLinks(r.content_urls);
      if (urls.length > 0) lines.push(`**Text:** ${urls.join(' · ')}`);
      return lines.join('\n');
    });
    return [{ type: 'text', text: blocks.join('\n\n') }];
  },
});
