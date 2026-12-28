/**
 * @fileoverview ris_search_gazette — browse Austria's promulgation record at every level of
 * government. `scope` selects the jurisdiction; the three federal era tiers (BgblAuth 2004+,
 * BgblPdf 1945–2003, BgblAlt 1848–1940) are auto-routed by the year in the number or the
 * publication-date interval, and the resolved application is echoed in enrichment. One call
 * serves one tier, so an interval overlapping two or three of them is rejected locally with
 * the boundaries to split at, rather than answered from whichever tier the start year
 * happened to name. State scopes pick a `series` (law vs ordinance gazette) and a
 * `state_era` (the authentic LgblAuth vs the state's earlier
 * Lgbl/LgblNO series) — orthogonal axes, with `legacy` under `ordinance_gazette` rejected
 * locally since Vbl has no legacy counterpart. Conditional filters are guarded locally before
 * any upstream call. Ordinance gazettes (Vbl) currently cover Tirol only — a non-Tirol request
 * short-circuits to a zero-hit notice rather than a server error. On metadata-only BgblAlt
 * (1848–1940), which has no full text, `query` is routed to `Titel` when `title` is omitted or
 * omitted in favor of `title` when both are supplied, with a notice disclosing what ran.
 * @module mcp-server/tools/definitions/ris-search-gazette
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline, markdownLink } from '@cyanheads/mcp-ts-core/utils';

import { parliamentaryMaterials } from '@/services/ris/parliamentary-materials.js';
import { MUNICIPAL_GAZETTE_NAMES } from '@/services/ris/reference/municipal-gazette-names.js';
import { foldStateName, RIS_STATES } from '@/services/ris/reference/states.js';
import {
  type GazetteApplication,
  type GazetteSearchParams,
  gazetteSortValues,
  type RisStateCode,
} from '@/services/ris/request-builder.js';
import { getRisService, type SharedSearchBudget } from '@/services/ris/ris-service.js';
import type { RisHit, RisSearchResult } from '@/services/ris/types.js';

import { rejectDroppedFilters } from './_dropped-filters.js';
import {
  failMinistrySearchError,
  filterText,
  foldQuery,
  foldStateNames,
  isoDateString,
  joinNotices,
  pageSizeParam,
  renderFields,
  renditionLinks,
  reversedWindowNotice,
  rewriteUnsupportedParam,
  SORT_DIRECTION_DESCRIPTION,
  servePageSize,
  spellingNoticeTrailer,
  type UnsupportedParam,
  umlautHint,
  unusedSortDirectionNotice,
} from './_shared.js';

const STATE_CODES = RIS_STATES.map((s) => s.code) as [RisStateCode, ...RisStateCode[]];
const GAZETTE_SCOPE_VALUES = ['federal', ...STATE_CODES, 'district', 'municipal'] as [
  'federal',
  ...RisStateCode[],
  'district',
  'municipal',
];
const STATE_CODE_SET = new Set<string>(STATE_CODES);
const STATES_BY_ELI_CODE = new Map<string, RisStateCode>(
  RIS_STATES.map((s) => [s.eliCode, s.code]),
);

/** RIS ignores this Bundesland on GrA. Filter the municipality search one upstream page at a time. */
function filterUpperAustria(result: RisSearchResult) {
  const hits: RisHit[] = [];
  const otherStates = new Set<string>();
  let otherCount = 0;
  let unknownCount = 0;
  for (const hit of result.hits) {
    const metadataState =
      hit.metadata.controller === 'Gemeinden'
        ? foldStateName(hit.metadata.state, STATE_CODE_SET)
        : undefined;
    let state: RisStateCode | undefined;
    if (typeof metadataState === 'string' && isStateScope(metadataState)) {
      state = metadataState;
    } else {
      const eliCode = /^GEMREA_([a-z]{2})_\d{5}_\d{8}_\S+$/iu.exec(hit.documentNumber)?.[1];
      if (eliCode !== undefined) state = STATES_BY_ELI_CODE.get(eliCode.toUpperCase());
    }
    if (state === 'oberoesterreich') {
      hits.push(hit);
    } else if (state === undefined) {
      unknownCount += 1;
    } else {
      otherCount += 1;
      otherStates.add(state);
    }
  }

  const exact = result.page === 1 && result.total === result.hits.length && unknownCount === 0;
  const total = exact ? hits.length : result.total;
  const other =
    otherCount > 0
      ? `Excluded ${otherCount} on this page from ${[...otherStates].sort().join(', ')}.`
      : undefined;
  const unknown =
    unknownCount > 0
      ? `Excluded ${unknownCount} on this page because RIS did not identify their Bundesland.`
      : undefined;
  const count = exact
    ? undefined
    : `Only verified Oberösterreich entries are shown. totalCount (${total}) is the upstream municipality total before state filtering.`;
  return { hits, total, notice: joinNotices(other, unknown, count) };
}

/** Binding label per gazette application (canonical seven-label list, Design Decisions). */
const GAZETTE_BINDING: Record<
  GazetteApplication,
  'authentic' | 'consolidated_informational' | 'historical_record'
> = {
  BgblAlt: 'historical_record',
  BgblAuth: 'authentic',
  BgblPdf: 'historical_record',
  Bvb: 'authentic',
  GrA: 'authentic',
  Lgbl: 'historical_record',
  LgblAuth: 'authentic',
  LgblNO: 'consolidated_informational',
  Vbl: 'authentic',
};

/** Roman-numeral part the federal `part` filter names — for the number/part consistency notice. */
const PART_ROMAN: Partial<Record<NonNullable<GazetteSearchParams['part']>, string>> = {
  part1: 'I',
  part2: 'II',
  part3: 'III',
};

/** States the Verordnungsblätter (Vbl) backend actually resolves — currently Tirol only. */
const VBL_COVERED = new Set<string>(['tirol']);

/** Enrichment notices for `query` on metadata-only BgblAlt (1848–1940), which has no full text. */
const BGBL_ALT_QUERY_TO_TITLE_NOTICE =
  'BgblAlt (1848–1940) is metadata-only with no full text, so query searched titles (Titel, which uses German boolean operators UND/ODER/NICHT, not English AND/OR/NOT).';
const BGBL_ALT_QUERY_DROPPED_NOTICE =
  'BgblAlt (1848–1940) is metadata-only with no full text, so title was applied and query was not applied.';

type GazetteEra = 'current' | 'imperial' | 'postwar';

/** True when a `scope` value is one of the nine Bundesländer. */
function isStateScope(scope: string): scope is RisStateCode {
  return STATE_CODE_SET.has(scope);
}

/** Year at the trailing edge of a gazette number ("171/2026", "189/1902"); bare numbers → undefined. */
function yearFromNumber(number: string | undefined): number | undefined {
  const match = number === undefined ? null : /(\d{4})\s*$/.exec(number.trim());
  return match ? Number.parseInt(match[1] as string, 10) : undefined;
}

/** Leading four-digit year of an ISO date ("1961-03-01" → 1961). */
function yearFromDate(date: string | undefined): number | undefined {
  const match = date === undefined ? null : /^(\d{4})/.exec(date.trim());
  return match ? Number.parseInt(match[1] as string, 10) : undefined;
}

/** One federal era tier as a date interval; `to` is absent for the open-ended current tier. */
interface FederalTier {
  readonly application: GazetteApplication;
  readonly era: GazetteEra;
  readonly from: string;
  /** Window as it reads in the cross-tier rejection message. */
  readonly label: string;
  readonly to?: string;
}

/**
 * The three federal era tiers, newest first. Each is a separate RIS application that clamps
 * a query to its own window, so the tiers are chronologically disjoint — no record is
 * reachable from two of them, and a range crossing a boundary decomposes into contiguous
 * per-tier segments (live-confirmed 2026-07-26: every tier answers zero for a range outside
 * its window, and answers the same total for a spanning range as for its own segment alone).
 * Between BgblAlt and BgblPdf lies a four-year break no application covers.
 */
const FEDERAL_TIERS: readonly [FederalTier, FederalTier, FederalTier] = [
  {
    application: 'BgblAuth',
    era: 'current',
    from: '2004-01-01',
    label: 'BgblAuth (2004 and later)',
  },
  {
    application: 'BgblPdf',
    era: 'postwar',
    from: '1945-01-01',
    label: 'BgblPdf (1945–2003)',
    to: '2003-12-31',
  },
  {
    application: 'BgblAlt',
    era: 'imperial',
    from: '1848-01-01',
    label: 'BgblAlt (1848–1940)',
    to: '1940-12-31',
  },
];

const [CURRENT_TIER, POSTWAR_TIER, IMPERIAL_TIER] = FEDERAL_TIERS;

/** The break between BgblAlt (ends 1940) and BgblPdf (resumes 1945) — no application covers it. */
const FEDERAL_GAP_FROM = '1941-01-01';
const FEDERAL_GAP_TO = '1944-12-31';

/**
 * True when a tier/gap window overlaps a requested interval. ISO `YYYY-MM-DD` orders
 * lexicographically and {@link isoDateString} guarantees the shape, so plain string
 * comparison is the date comparison. An absent request bound is open in that direction.
 */
function windowOverlaps(
  windowFrom: string,
  windowTo: string | undefined,
  from: string | undefined,
  to: string | undefined,
): boolean {
  return !(
    (to !== undefined && windowFrom > to) ||
    (windowTo !== undefined && from !== undefined && from > windowTo)
  );
}

/**
 * True when a *bounded* federal interval reaches into the 1941–1944 break. A query with no
 * date bound at all is unbounded in both directions and would trivially overlap it, which
 * says nothing about what the caller asked for.
 */
function touchesFederalGap(from: string | undefined, to: string | undefined): boolean {
  if (from === undefined && to === undefined) return false;
  return windowOverlaps(FEDERAL_GAP_FROM, FEDERAL_GAP_TO, from, to);
}

/** Every era tier whose window intersects the requested publication-date interval. */
function owningFederalTiers(
  from: string | undefined,
  to: string | undefined,
): readonly FederalTier[] {
  return FEDERAL_TIERS.filter((tier) => windowOverlaps(tier.from, tier.to, from, to));
}

/** Tier the year bucket names — used for a `number`'s year and for an interval no tier owns. */
function tierForYear(year: number | undefined): FederalTier {
  if (year === undefined || year >= 2004) return CURRENT_TIER;
  if (year >= 1945) return POSTWAR_TIER;
  return IMPERIAL_TIER;
}

/**
 * Route a federal (Bundesgesetzblatt) query to its era tier, alongside `routedBy` — the
 * caller input that selected it, since no field names a tier outright. `part: pre_1997` (the
 * partless BGBl exists only in the post-war tier) and a year-bearing `number` decide it
 * directly and are never rejected. Otherwise the publication-date interval decides: one
 * owning tier serves it; an interval no tier owns — the 1941–1944 break, or pre-1848 — falls
 * back to the year bucket and answers zero honestly; an interval overlapping two or three
 * tiers comes back as `spans` for the handler to reject, since one call serves one
 * application and any single choice would drop the rest of the interval without saying so.
 */
function resolveFederalTier(
  number: string | undefined,
  publishedFrom: string | undefined,
  publishedTo: string | undefined,
  part: GazetteSearchParams['part'],
):
  | { readonly routedBy: string; readonly spans: readonly FederalTier[] }
  | { readonly routedBy: string; readonly tier: FederalTier } {
  if (part === 'pre_1997') return { routedBy: "part: 'pre_1997'", tier: POSTWAR_TIER };
  if (number !== undefined) {
    const numberYear = yearFromNumber(number);
    if (numberYear !== undefined) {
      return { routedBy: `number '${number}'`, tier: tierForYear(numberYear) };
    }
  }
  if (publishedFrom === undefined && publishedTo === undefined) {
    return { routedBy: "scope 'federal'", tier: CURRENT_TIER };
  }
  // The interval as it was asked for, marking an open-ended bound.
  const routedBy =
    publishedFrom !== undefined && publishedTo !== undefined
      ? `published_from ${publishedFrom} / published_to ${publishedTo}`
      : publishedFrom !== undefined
        ? `published_from ${publishedFrom} with no published_to (open-ended)`
        : `published_to ${publishedTo} with no published_from (open-ended)`;
  const owning = owningFederalTiers(publishedFrom, publishedTo);
  if (owning.length > 1) return { routedBy, spans: owning };
  return {
    routedBy,
    tier: owning[0] ?? tierForYear(yearFromDate(publishedFrom) ?? yearFromDate(publishedTo)),
  };
}

/**
 * The rejection message for a spanning interval: the interval as it was asked for, the tier
 * windows it reaches, and the boundary dates to split at, oldest first.
 */
function crossTierMessage(spans: readonly FederalTier[], interval: string): string {
  const windows = spans.map((tier) => tier.label).join(', ');
  const boundaries = spans
    .slice(0, -1)
    .map((tier) => tier.from)
    .reverse()
    .join(' and ');
  return `${interval} spans ${spans.length} federal era tiers — ${windows}. One call serves one tier, so this range would return only part of the interval. Split it at ${boundaries} and issue one call per tier.`;
}

/**
 * The gazette a call resolved to, named the way the caller selected it — by `scope`,
 * `series`, and `state_era` for the fixed jurisdictions, and for the two historical federal
 * tiers by the window plus `routedBy`, the `number`, `part`, or date bound that landed the
 * call there (no input names a tier outright).
 */
function gazetteLabel(application: GazetteApplication, scope: string, routedBy: string): string {
  switch (application) {
    case 'BgblAlt':
      return `the 1848–1940 federal gazette, which ${routedBy} selected`;
    case 'BgblAuth':
      return 'the 2004-and-later federal gazette';
    case 'BgblPdf':
      return `the 1945–2003 federal gazette, which ${routedBy} selected`;
    case 'Bvb':
      return "scope 'district'";
    case 'GrA':
      return "scope 'municipal'";
    case 'Lgbl':
      return `state_era 'legacy' under scope '${scope}'`;
    case 'LgblAuth':
      return `scope '${scope}'`;
    case 'LgblNO':
      return "the Niederösterreich systematic collection (scope 'niederoesterreich', state_era 'legacy')";
    case 'Vbl':
      return "series 'ordinance_gazette'";
  }
}

/**
 * A request-builder rejection restated in the vocabulary the caller sent — the tool's own
 * field names, and `where`, the resolved gazette named by the selection behind it (see
 * {@link gazetteLabel}), which the builder never receives. Returns `undefined` for anything
 * this tool has nothing more precise to say about, leaving the builder's message in place.
 *
 * Each corrective has to hold for every gazette its rejection is reachable from. `number`
 * and `part` reach exactly one application each, so they can name the switch that works;
 * `issuer` and `type` reach several, so they state the limit and stop rather than send the
 * caller to a gazette other than the one they asked about.
 */
function callerFacingRejection(rejected: UnsupportedParam, where: string): string | undefined {
  switch (rejected.param) {
    case 'issuer':
      return `issuer is not available for ${where} — the issuing-body filter covers the 2004-and-later federal gazette and ordinance gazettes. Drop issuer.`;
    case 'number':
      return `number is not available for ${where}. Use systematic_number for the Gliederungszahl, or set state_era: 'current' to search Niederösterreich's authentic Landesgesetzblatt by number.`;
    case 'part':
      return `part is not available for ${where} — federal gazette parts I/II/III exist only from 1997. Drop part.`;
    case 'sortBy':
      if (rejected.value === undefined) return;
      return `sort_by: '${rejected.value}' is not available for ${where}.${
        rejected.alternatives.length > 0
          ? ` Use sort_by: ${rejected.alternatives.map((value) => `'${value}'`).join(' or ')}, or drop sort_by.`
          : ' Drop sort_by — this gazette carries no sortable column.'
      }`;
    case 'type':
      return `type is not available for ${where}. Drop type — it filters the federal gazette from 1945 on and state law gazettes.`;
    default:
      return;
  }
}

const ContentUrlsSchema = z
  .object({
    xml: z.string().optional().describe('XML rendition URL (RIS Nutzdaten schema).'),
    html: z.string().optional().describe('HTML rendition URL.'),
    pdf: z.string().optional().describe('PDF rendition URL.'),
    rtf: z.string().optional().describe('RTF rendition URL.'),
  })
  .describe(
    'Rendition URLs of the main document. BgblAlt carries none (metadata-only, ÖNB scans); district/municipal gazettes publish the authentic PDF only (see authentic_pdf_url).',
  );

export const GazetteRecordSchema = z
  .object({
    document_number: z
      .string()
      .describe(
        'Technical RIS document number (e.g. BGBLA_2026_II_171, 1961_194_0, rgb1902_…, LGBLA_SA_…, VBL_TI_…, BVB_ST_…, GEMREA_OB_…) — pass together with application to ris_get_document.',
      ),
    application: z
      .string()
      .describe(
        'RIS application the entry belongs to — the gazette the call was routed to: BgblAuth, BgblPdf, or BgblAlt (federal, by era), LgblAuth, Lgbl, or LgblNO (state), Vbl (ordinance gazette), Bvb (district), or GrA (municipal). Pass it with document_number to ris_get_document.',
      ),
    gazette_number: z
      .string()
      .optional()
      .describe(
        'Gazette number (Bgblnummer / Lgblnummer / Kundmachungsnummer / BgblAlt Fundstelle), where assigned.',
      ),
    promulgation: z
      .string()
      .optional()
      .describe(
        'The gazette that carried the entry — on the 1945–2003 federal tier its citation (Fundstelle, e.g. "StGBl. Nr. 1/1945", "BGBl. I Nr. 50/1999"), on the 1848–1940 tier the gazette title (Kundmachungsorgan, e.g. "Staatsgesetzblatt für die Republik Österreich"), or on district gazettes the promulgation organ (Kundmachungsorgan, e.g. "VBl. JE Nr."). Gazettes filed in one tier can share a gazette_number — the 1945 StGBl. and BGBl., and the 1848–1940 gazettes in their changeover years — and this tells them apart.',
      ),
    part: z
      .string()
      .optional()
      .describe('Federal gazette part (Teil — I / II / III), where the tier carries a part split.'),
    type: z
      .string()
      .optional()
      .describe(
        'Norm/document type (Typ — Gesetz, Verordnung, …) — glossary: ris_list_reference topic law_types.',
      ),
    published: z
      .string()
      .optional()
      .describe('Promulgation / publication date (Kundmachungsdatum / Ausgabedatum).'),
    issuer: z
      .string()
      .optional()
      .describe('Issuing body (Einbringer / Organ), where the record carries one.'),
    state: z
      .string()
      .optional()
      .describe('Bundesland as RIS writes it — district and municipal gazettes.'),
    district: z
      .string()
      .optional()
      .describe('Bezirk as RIS writes it — municipal gazettes, where RIS supplies it.'),
    district_authority: z
      .string()
      .optional()
      .describe(
        'District administrative authority (Bezirksverwaltungsbehörde) — district gazettes only.',
      ),
    municipality: z
      .string()
      .optional()
      .describe(
        'Municipality the promulgation belongs to (Gemeinde) — municipal gazettes only. When RIS omits Gemeinde, derived only for Organ names that exactly match the RIS municipality vocabulary.',
      ),
    title: z.string().optional().describe('Full document title, HTML markup stripped.'),
    short_title: z.string().optional().describe('Short title (Kurztitel), where assigned.'),
    eli: z
      .string()
      .optional()
      .describe(
        'European Legislation Identifier, where RIS assigns one (BgblAuth and LgblAuth entries). Pass it to ris_get_document as document_url to read this entry.',
      ),
    celex_references: z
      .array(z.string().describe('One CELEX number of a transposed EU act, as RIS writes it.'))
      .describe(
        'CELEX numbers of the EU acts this entry transposes — RIS CelexNummer metadata (BgblAuth, BgblPdf, LgblAuth; LgblNO CelexNummern) plus [CELEX-Nr.: …] title markers. LgblNO keeps the older form with a two-digit year (383L0189) and corrigendum suffixes (394L0010R(01)). Empty when none.',
      ),
    parliamentary_materials: parliamentaryMaterials
      .optional()
      .describe(
        'Parliamentary references as filed on a federal or state act. Federal bill, motion and committee numbers are lists, including singletons. Older entries carry chamber references as prose.',
      ),
    systematic_number: z
      .string()
      .optional()
      .describe(
        'Niederösterreich systematic classification number (Gliederungszahl, e.g. 0001/1-62) — LgblNO only, which carries no gazette number; cite an LgblNO entry by this plus issue.',
      ),
    issue: z
      .string()
      .optional()
      .describe(
        'Gazette issue (Stück) the entry appeared in — LgblNO StueckNummer, BgblAlt Stueck.',
      ),
    start_page: z
      .string()
      .optional()
      .describe('First page of the entry in the gazette volume (Anfangsseite) — BgblAlt only.'),
    binding: z
      .enum(['authentic', 'consolidated_informational', 'historical_record'])
      .describe(
        'Legal binding status: authentic (amtssigniert, legally binding — BgblAuth/LgblAuth/Vbl/Bvb/GrA), historical_record (superseded/pre-e-Recht promulgation — BgblPdf/BgblAlt/Lgbl), or consolidated_informational (NÖ systematic collection — LgblNO).',
      ),
    authentic_pdf_url: z
      .string()
      .optional()
      .describe(
        'The amtssigniert authentic PDF (.pdfsig, Authentisch DataType) — the legally binding artifact — where the gazette publishes one.',
      ),
    alex_url: z
      .string()
      .optional()
      .describe(
        'ÖNB ALEX scan of the gazette issue (AlexUrl) — the fetchable document for the metadata-only imperial/interwar tier (BgblAlt, 1848–1940), which carries no content_urls.',
      ),
    document_url: z
      .string()
      .optional()
      .describe(
        'RIS link to the gazette document (DokumentUrl): its ELI on BgblAuth and LgblAuth, a Dokument.wxe web view elsewhere. Pass it to ris_get_document as document_url to read this entry.',
      ),
    content_urls: ContentUrlsSchema,
  })
  .describe('One gazette entry from the resolved application.');

export type GazetteRecord = z.infer<typeof GazetteRecordSchema>;

/** Pick the four core rendition URLs off a normalized hit. */
function pickContentUrls(hit: RisHit): GazetteRecord['content_urls'] {
  const { html, pdf, rtf, xml } = hit.contentUrls;
  return {
    ...(xml !== undefined && { xml }),
    ...(html !== undefined && { html }),
    ...(pdf !== undefined && { pdf }),
    ...(rtf !== undefined && { rtf }),
  };
}

/**
 * Map a normalized RIS hit to the tool's record shape. The routed application drives the binding
 * label and is the record's own `application` — the code `ris_get_document` resolves its number in.
 */
export function toRecord(hit: RisHit, application: GazetteApplication): GazetteRecord {
  const base: GazetteRecord = {
    application,
    binding: GAZETTE_BINDING[application],
    celex_references: [],
    content_urls: pickContentUrls(hit),
    document_number: hit.documentNumber,
    ...('parliamentaryMaterials' in hit.metadata && {
      parliamentary_materials: hit.metadata.parliamentaryMaterials,
    }),
    ...(hit.contentUrls.authentic !== undefined && {
      authentic_pdf_url: hit.contentUrls.authentic,
    }),
    ...(hit.documentUrl !== undefined && { document_url: hit.documentUrl }),
  };
  const issuer = hit.submitter ?? hit.organ;
  const md = hit.metadata;
  if (md.controller === 'Bundesrecht') {
    return {
      ...base,
      ...(md.alexUrl !== undefined && { alex_url: md.alexUrl }),
      celex_references: [...md.celexReferences],
      ...(md.eli !== undefined && { eli: md.eli }),
      ...(md.gazetteNumber !== undefined && { gazette_number: md.gazetteNumber }),
      ...(md.issue !== undefined && { issue: md.issue }),
      ...(issuer !== undefined && { issuer }),
      ...(md.part !== undefined && { part: md.part }),
      ...(md.promulgation !== undefined && { promulgation: md.promulgation }),
      ...(md.publishedDate !== undefined && { published: md.publishedDate }),
      ...(md.shortTitle !== undefined && { short_title: md.shortTitle }),
      ...(md.startPage !== undefined && { start_page: md.startPage }),
      ...(md.title !== undefined && { title: md.title }),
      ...(md.normType !== undefined && { type: md.normType }),
    };
  }
  if (md.controller === 'Landesrecht') {
    return {
      ...base,
      celex_references: [...md.celexReferences],
      ...(md.eli !== undefined && { eli: md.eli }),
      ...(md.gazetteNumber !== undefined && { gazette_number: md.gazetteNumber }),
      ...(md.issue !== undefined && { issue: md.issue }),
      ...(issuer !== undefined && { issuer }),
      ...(md.publishedDate !== undefined && { published: md.publishedDate }),
      ...(md.shortTitle !== undefined && { short_title: md.shortTitle }),
      ...(md.systematicNumber !== undefined && { systematic_number: md.systematicNumber }),
      ...(md.title !== undefined && { title: md.title }),
      ...(md.normType !== undefined && { type: md.normType }),
    };
  }
  if (md.controller === 'Bezirke') {
    return {
      ...base,
      ...(md.districtAuthority !== undefined && { district_authority: md.districtAuthority }),
      ...(md.gazetteNumber !== undefined && { gazette_number: md.gazetteNumber }),
      ...(issuer !== undefined && { issuer }),
      ...(md.promulgation !== undefined && { promulgation: md.promulgation }),
      ...(md.publishedDate !== undefined && { published: md.publishedDate }),
      ...(md.shortTitle !== undefined && { short_title: md.shortTitle }),
      ...(md.state !== undefined && { state: md.state }),
      ...(md.title !== undefined && { title: md.title }),
      ...(md.normType !== undefined && { type: md.normType }),
    };
  }
  if (md.controller === 'Gemeinden') {
    const municipality =
      md.municipality ??
      (hit.organ !== undefined && MUNICIPAL_GAZETTE_NAMES.has(hit.organ) ? hit.organ : undefined);
    return {
      ...base,
      ...(md.district !== undefined && { district: md.district }),
      ...(md.gazetteNumber !== undefined && { gazette_number: md.gazetteNumber }),
      ...(issuer !== undefined && { issuer }),
      ...(municipality !== undefined && { municipality }),
      ...(md.publishedDate !== undefined && { published: md.publishedDate }),
      ...(md.shortTitle !== undefined && { short_title: md.shortTitle }),
      ...(md.state !== undefined && { state: md.state }),
      ...(md.title !== undefined && { title: md.title }),
      ...(md.normType !== undefined && { type: md.normType }),
    };
  }
  return base;
}

export const risSearchGazette = tool('ris_search_gazette', {
  title: 'Search Austrian Gazettes',
  description:
    'Browse Austria’s promulgation record — the authentic, legally binding gazettes — at every level of government. scope picks the jurisdiction: federal (default; the Bundesgesetzblatt across three era tiers auto-routed by year — BgblAuth 2004+ authentic, BgblPdf 1945–2003, BgblAlt 1848–1940 metadata-only ÖNB scans; one call serves one tier, so a published_from/published_to interval crossing 2004-01-01 or 1945-01-01 is rejected with the boundaries to split at, and RIS carries no federal gazette for 1941–1944), one Bundesland (its Landesgesetzblatt), district (Bezirke promulgations), or municipal (Gemeinde promulgations). For a state scope, series selects law gazettes (law_gazette, the default → LGBl) vs ordinance gazettes (ordinance_gazette → Verordnungsblätter, currently Tirol only), and state_era picks which era of that series to search: current (the default → the authentic LGBl) or legacy (the state’s earlier non-authentic series — Niederösterreich’s systematic LgblNO, or the older Lgbl elsewhere; Wien carries neither, and ordinance gazettes have no legacy series). Filter by query (full text; on metadata-only BgblAlt 1848–1940, which has no full text, query searches titles unless title is also set — narrow BgblAlt with title, number, and published_from/published_to), title, number ("171/2026" — a pre-2004 number auto-routes to the right era tier), part (federal I/II/III or pre_1997), type (laws/regulations/announcements/other), published_from/to, issuer (federal or ordinance gazettes only), district_authority (district only), municipality (municipal only), or state (district and municipal only). Use systematic_number and in_force_as_of for legacy Niederösterreich only. Municipal Oberösterreich requires an exact municipality name; RIS cannot serve a state-wide query there. Every result carries a binding label (authentic vs historical_record vs consolidated_informational) and the amtssigniert authentic PDF wherever it exists — the binding artifact, never a paraphrase. For one known gazette number, ris_lookup_citation resolves it directly. Coverage windows, era tiers, and part semantics: ris_list_reference topic applications or gazette_parts.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    scope: foldStateNames(z.enum(GAZETTE_SCOPE_VALUES).default('federal'), {
      definition: 'ris_search_gazette',
      field: 'scope',
    }).describe(
      'Jurisdiction level: federal (default — the Bundesgesetzblatt, era tier auto-routed), a Bundesland (burgenland … wien, its Landesgesetzblatt), district (Bezirke promulgations), or municipal (Gemeinde promulgations).',
    ),
    state: foldStateNames(z.enum(STATE_CODES).optional(), {
      definition: 'ris_search_gazette',
      field: 'state',
    }).describe(
      'District or municipal only. Filter by Bundesland. Municipal Oberösterreich requires municipality because RIS does not support the state filter there.',
    ),
    series: z
      .enum(['law_gazette', 'ordinance_gazette'])
      .optional()
      .describe(
        'State scopes only. law_gazette (default when omitted) searches the authentic Landesgesetzblatt; ordinance_gazette searches the Verordnungsblätter (Vbl — currently Tirol only, 2022+).',
      ),
    state_era: z
      .enum(['current', 'legacy'])
      .optional()
      .describe(
        'State scopes only. current (default when omitted) searches the authentic Landesgesetzblatt; legacy searches the state’s earlier non-authentic series — Niederösterreich’s systematic LgblNO collection, or the historical Lgbl for the other Bundesländer (Wien carries neither).',
      ),
    query: filterText
      .optional()
      .describe(
        'Full-text search (Suchworte). Boolean operators UND/ODER/NICHT (AND/OR/NOT are not operators here), parentheses, quoted phrases (paired typographic quotes such as „…“ and «…» in full text are searched as straight double quotes with a notice); wildcard * is trailing-only. BgblAlt (1848–1940) has no full text: query searches titles (Titel, the same operators) when title is omitted and is not applied when title is also set — narrow BgblAlt with title, number, and published_from/published_to. Syntax: ris_list_reference topic search_syntax. Omit to leave unfiltered ("" reads as omitted; whitespace-only values are rejected). Write umlauts as ä, ö or ü. RIS ignores letter case and treats ss and ß alike.',
      ),
    title: filterText
      .optional()
      .describe(
        'Title search (Titel) — phrase field: * allowed leading or trailing with ≥2 characters beside it. Omit to leave unfiltered ("" reads as omitted; whitespace-only values are rejected). Write umlauts as ä, ö or ü. RIS ignores letter case and treats ss and ß alike.',
      ),
    number: filterText
      .optional()
      .describe(
        'Gazette number, e.g. "171/2026" (federal; the cited form "BGBl. II Nr. 171/2026" works from 2004 only — earlier tiers match the bare "194/1961"), "61/2026" (state), a Kundmachungsnummer (district/municipal). A trailing year routes a federal query to the right era tier; a bare number searches the current tier. Omit to leave unfiltered ("" reads as omitted; whitespace-only values are rejected).',
      ),
    systematic_number: filterText
      .regex(/^[^*?]*$/u, 'Use a full classification or its four-digit family without wildcards.')
      .optional()
      .describe(
        'Gliederungszahl for scope niederoesterreich with state_era legacy only. Pass the full classification (0001/1-62 or 6075-1) or its four-digit family (0001). Preserve leading zeros. RIS matches families and full classifications; partial compound codes do not prefix-match. Omit to leave unfiltered.',
      ),
    in_force_as_of: isoDateString
      .optional()
      .describe(
        'Date in force (FassungVom, YYYY-MM-DD) for scope niederoesterreich with state_era legacy only. Omit to search across all versions without a force-date restriction.',
      ),
    part: z
      .enum(['part1', 'part2', 'part3', 'pre_1997'])
      .optional()
      .describe(
        'Federal only. part1 (Gesetze) | part2 (Verordnungen) | part3 (Staatsverträge) — parts exist from 1997; pre_1997 searches the older partless BGBl (routes to the 1945–2003 tier). Semantics: ris_list_reference topic gazette_parts.',
      ),
    type: z
      .enum(['laws', 'regulations', 'announcements', 'other'])
      .optional()
      .describe(
        'Document-type filter (Typ) for federal and state law gazettes: laws (Gesetze) | regulations (Verordnungen) | announcements (Kundmachungen) | other (Sonstiges).',
      ),
    published_from: isoDateString
      .optional()
      .describe(
        'Earliest promulgation date (YYYY-MM-DD). A pre-2004 range routes a federal query to an earlier era tier. Federal: the interval must stay inside one tier — set published_to as well, since a one-sided bound is open into every tier beyond it.',
      ),
    published_to: isoDateString
      .optional()
      .describe(
        'Latest promulgation date (YYYY-MM-DD). Federal: the interval must stay inside one era tier, so pair it with published_from — an interval crossing 2004-01-01 or 1945-01-01 is rejected with the boundaries to split at.',
      ),
    issuer: filterText
      .optional()
      .describe(
        'Issuing body — federal (EinbringendeStelle: a ministry abbreviation such as "BMF" or a full designation; an abbreviation missing from ris_list_reference topic ministries is rejected, a full designation missing from it is sent as written) or ordinance gazettes (Vbl Einbringer, exact match with no wildcards: Landeshauptmann/frau, Landesregierung, Amt der Landesregierung, Sonstige Landesbehörden) only. Omit to leave unfiltered ("" reads as omitted; whitespace-only values are rejected).',
      ),
    district_authority: filterText
      .optional()
      .describe(
        'District only. Bezirksverwaltungsbehörde name, e.g. "Bezirkshauptmannschaft Liezen" — full list: ris_list_reference topic district_authorities. Omit to leave unfiltered ("" reads as omitted; whitespace-only values are rejected).',
      ),
    municipality: filterText
      .optional()
      .describe(
        'Municipal only. Exact municipality name (Gemeinde), as indexed by RIS, including capitalization, accents and punctuation. RIS rejects wildcards here. Omit to leave unfiltered ("" reads as omitted; whitespace-only values are rejected).',
      ),
    sort_by: z
      .enum(['published', 'number'])
      .optional()
      .describe(
        'Sort column: published (Kundmachungsdatum) or number. Availability varies by tier; default: upstream order.',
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
      .array(GazetteRecordSchema)
      .describe(
        'Matching gazette entries for the requested page. Totals, paging, and the served application in enrichment.',
      ),
  }),
  enrichment: {
    totalCount: z
      .number()
      .describe(
        'Total entries across all pages. A municipal Oberösterreich notice identifies when this counts upstream matches before local state filtering.',
      ),
    page: z.number().describe('1-based page number RIS served.'),
    pageSize: z.number().describe('Page size RIS applied.'),
    truncated: z
      .boolean()
      .optional()
      .describe('Present and true when more pages exist beyond this one — raise page to continue.'),
    servedApplication: z
      .string()
      .describe(
        'The RIS application that served the query — for federal, the single era tier auto-routed from the number’s year or the publication-date interval (BgblAuth 2004+, BgblPdf 1945–2003, BgblAlt 1848–1940); otherwise the resolved state/district/municipal application.',
      ),
    notice: z
      .string()
      .optional()
      .describe(
        'The served page size when it differs from page_size; then, when sort_direction came without sort_by, that it was ignored and the sort_by values to use; then a BgblAlt query-handling note when query is passed on the metadata-only 1848–1940 tier (routed to titles, or not applied when title is also set), then municipal Oberösterreich filtering and how to interpret totalCount, then zero-hit guidance — the likely cause and the concrete next call; or, when the check of a filter made only of symbols could not finish, that RIS may have dropped it. A reversed window (published_from later than published_to) is answered without a RIS request: 0 entries, and the swapped bounds to retry with in place of the guidance.',
      ),
  },
  enrichmentTrailer: { notice: spellingNoticeTrailer },
  errors: [
    {
      reason: 'scope_filter_mismatch',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A filter was combined with a scope that does not support it (part off federal; series/state_era off a state scope; state outside district/municipal; district_authority off district; municipality off municipal; issuer outside federal/ordinance gazettes; systematic_number or in_force_as_of outside legacy Niederösterreich), municipal Oberösterreich was requested without municipality, or series: ordinance_gazette was combined with state_era: legacy (ordinance gazettes have no legacy counterpart) — rejected locally before any upstream call; the message names the offending pair.',
      recovery:
        'Drop the named filter or adjust scope: part applies only to scope: federal; series and state_era only to a state scope; state only to scope: district or municipal; district_authority only to scope: district; municipality only to scope: municipal; issuer only to federal or ordinance gazettes. systematic_number and in_force_as_of require scope: niederoesterreich and state_era: legacy in the law gazette. For municipal Oberösterreich, provide the exact municipality name as indexed by RIS. state_era: legacy has no ordinance-gazette counterpart — drop one of that pair. Semantics: ris_list_reference topic gazette_parts or applications.',
    },
    {
      reason: 'cross_tier_range',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A federal published_from/published_to interval overlaps more than one Bundesgesetzblatt era tier (BgblAuth 2004+, BgblPdf 1945–2003, BgblAlt 1848–1940) — including a one-sided bound, which is open into every tier beyond it. Rejected locally before any upstream call: one call serves exactly one application, so a spanning range would return the records of a single tier and silently omit the rest of the interval. A year-bearing number or part: pre_1997 names the tier outright and is never rejected.',
      recovery:
        'Split the date range at each era boundary — 2004-01-01 (BgblAuth begins) and 1945-01-01 (BgblPdf begins) — and issue one call per tier, then combine the results. Set both published_from and published_to: a one-sided bound spans every tier beyond it. RIS carries no federal gazette for 1941–1944. Tier windows: ris_list_reference topic gazette_parts.',
    },
    {
      reason: 'unresolved_ministry',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A federal issuer is an abbreviation-shaped value matching no row of the RIS ministries table (the message names the closest matches), or a ministry the table lists only for another issuer parameter (the message names the parameters that accept it) — rejected locally before any upstream call. A value the table does not know that contains a space is sent to RIS as written instead.',
      recovery:
        'Pass a ministry abbreviation or full designation from ris_list_reference topic ministries whose "Accepted by" includes einbringende_stelle — the message names the closest matches when there are any.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_query',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A page past the last page of results; or a parameter the resolved gazette does not carry — sort_by, number, type, part, issuer, or a state absent from the historical Lgbl series — rejected locally before any upstream call, naming the field and the gazette that rejected it (by scope/series/state_era, or for a federal era tier by its window and the input that routed there); or RIS dropping a text filter whose value holds no Latin letter or digit 0–9, such as "!!!", which leaves the search unfiltered by it — the message names the field; or RIS rejecting a value in-band (the Client error message is passed through verbatim, in German, and it does not name the page).',
      recovery:
        'For a page past the end, request a lower page, starting from 1. Otherwise correct the parameter named in the message, or drop it if this gazette does not carry it. Part and type semantics: ris_list_reference topic gazette_parts or law_types.',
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
      district_authority: districtAuthority,
      in_force_as_of: inForceAsOf,
      issuer,
      municipality,
      number,
      published_from: publishedFrom,
      published_to: publishedTo,
      query,
      scope,
      series,
      state,
      state_era: stateEra,
      systematic_number: systematicNumber,
      title,
    } = input;
    const isState = isStateScope(scope);

    const fail = (message: string) => ctx.fail('scope_filter_mismatch', message);

    if (
      (systematicNumber !== undefined || inForceAsOf !== undefined) &&
      !(scope === 'niederoesterreich' && stateEra === 'legacy' && series !== 'ordinance_gazette')
    ) {
      const field = systematicNumber !== undefined ? 'systematic_number' : 'in_force_as_of';
      throw fail(
        `${field} applies only to the law gazette with scope: 'niederoesterreich' and state_era: 'legacy'.`,
      );
    }
    if (input.part !== undefined && scope !== 'federal') {
      throw fail(`part applies only to scope: federal — got scope: '${scope}'.`);
    }
    if (series !== undefined && !isState) {
      throw fail(`series applies only to a state scope (a Bundesland) — got scope: '${scope}'.`);
    }
    if (stateEra !== undefined && !isState) {
      throw fail(`state_era applies only to a state scope (a Bundesland) — got scope: '${scope}'.`);
    }
    if (districtAuthority !== undefined && scope !== 'district') {
      throw fail(`district_authority applies only to scope: district — got scope: '${scope}'.`);
    }
    if (municipality !== undefined && scope !== 'municipal') {
      throw fail(`municipality applies only to scope: municipal — got scope: '${scope}'.`);
    }
    if (state !== undefined && scope !== 'district' && scope !== 'municipal') {
      throw fail(`state applies only to scope: district or municipal — got scope: '${scope}'.`);
    }
    const filterMunicipalState = scope === 'municipal' && state === 'oberoesterreich';
    if (filterMunicipalState && municipality === undefined) {
      throw fail(
        'RIS cannot filter the municipal gazette by Oberösterreich. Set municipality to the exact name as indexed by RIS.',
      );
    }
    if (
      issuer !== undefined &&
      !(scope === 'federal' || (isState && series === 'ordinance_gazette'))
    ) {
      throw fail(
        `issuer applies only to federal or ordinance gazettes — got scope: '${scope}'${isState ? ' with law_gazette' : ''}.`,
      );
    }
    if (series === 'ordinance_gazette' && stateEra === 'legacy') {
      throw fail(
        "state_era: 'legacy' cannot be combined with series: 'ordinance_gazette' — the Verordnungsblätter have no legacy series; RIS carries the authentic Vbl only.",
      );
    }

    let application: GazetteApplication;
    let era: GazetteEra | undefined;
    // Only the federal era tiers are routed rather than named; elsewhere the scope is the
    // selection, and the gazette label ignores this.
    let routedBy = `scope '${scope}'`;
    if (scope === 'federal') {
      const routed = resolveFederalTier(number, publishedFrom, publishedTo, input.part);
      routedBy = routed.routedBy;
      if ('spans' in routed) {
        throw ctx.fail('cross_tier_range', crossTierMessage(routed.spans, routedBy));
      }
      application = routed.tier.application;
      era = routed.tier.era;
    } else if (scope === 'district') {
      application = 'Bvb';
    } else if (scope === 'municipal') {
      application = 'GrA';
    } else if (series === 'ordinance_gazette') {
      application = 'Vbl';
    } else if (stateEra === 'legacy') {
      application = scope === 'niederoesterreich' ? 'LgblNO' : 'Lgbl';
    } else {
      application = 'LgblAuth';
    }

    const served = servePageSize(input.page_size);

    // Two calls are answered here with an empty page instead of a RIS request. Vbl
    // (Verordnungsblätter) resolves Tirol only upstream, where a non-Tirol request would 500
    // rather than return a zero-hit. A reversed window holds no dates, and RIS's empty page for
    // it reads as a real zero-hit; it overlaps at most one era tier, so routing above never
    // rejects it as cross-tier.
    const localAnswer =
      application === 'Vbl' && !VBL_COVERED.has(scope)
        ? "0 gazette entries matched. Verordnungsblätter in RIS currently cover Tirol (2022+) — other states' ordinance gazettes are not yet published here."
        : reversedWindowNotice([['published_from', publishedFrom, 'published_to', publishedTo]]);
    if (localAnswer !== undefined) {
      ctx.enrich.total(0);
      ctx.enrich({
        page: input.page ?? 1,
        pageSize: served.pageSize ?? 20,
        servedApplication: application,
      });
      ctx.enrich.notice(joinNotices(served.notice, localAnswer));
      return { results: [] };
    }

    const stateForBuilder =
      isState && application !== 'LgblNO' ? scope : filterMunicipalState ? undefined : state;

    /**
     * BgblAlt (1848–1940) is metadata-only with no document text, so RIS silently ignores
     * Suchworte there and buildGazetteRequest rejects query for BgblAlt. Route query to Titel
     * when title is absent, or keep title and omit query when both are supplied, disclosing
     * what ran in the notice.
     */
    let effectiveQuery = query;
    let effectiveTitle = title;
    let bgblAltQueryNotice: string | undefined;
    if (application === 'BgblAlt' && query !== undefined) {
      effectiveQuery = undefined;
      if (title === undefined) {
        effectiveTitle = query;
        bgblAltQueryNotice = BGBL_ALT_QUERY_TO_TITLE_NOTICE;
      } else {
        bgblAltQueryNotice = BGBL_ALT_QUERY_DROPPED_NOTICE;
      }
    }

    const phrase = foldQuery(effectiveQuery);
    const params: GazetteSearchParams = {
      application,
      ...(phrase.query !== undefined && { query: phrase.query }),
      ...(effectiveTitle !== undefined && { title: effectiveTitle }),
      ...(number !== undefined && { number }),
      ...(systematicNumber !== undefined && { systematicNumber }),
      ...(inForceAsOf !== undefined && { inForceAsOf }),
      ...(input.part !== undefined && { part: input.part }),
      ...(input.type !== undefined && { type: input.type }),
      ...(publishedFrom !== undefined && { publishedFrom }),
      ...(publishedTo !== undefined && { publishedTo }),
      ...(issuer !== undefined && { issuer }),
      ...(stateForBuilder !== undefined && { state: stateForBuilder }),
      ...(districtAuthority !== undefined && { districtAuthority }),
      ...(municipality !== undefined && { municipality }),
      ...(input.sort_by !== undefined && { sortBy: input.sort_by }),
      ...(input.sort_direction !== undefined && { sortDirection: input.sort_direction }),
      ...(input.page !== undefined && { page: input.page }),
      ...(served.pageSize !== undefined && { pageSize: served.pageSize }),
    };

    // Restate a builder rejection in this tool's vocabulary, then map it and every service
    // failure onto the declared contract so reason + recovery reach the wire (neither
    // carries them on its own). The builder's `state` comes from scope; a state the gazette
    // lacks only reaches it under state_era: legacy, so state_era is the field to correct.
    const budget: SharedSearchBudget = {};
    const result = await getRisService()
      .searchGazette(params, ctx, budget)
      .catch((err: unknown) => {
        throw failMinistrySearchError(
          rewriteUnsupportedParam(err, (rejected) =>
            callerFacingRejection(rejected, gazetteLabel(application, scope, routedBy)),
          ),
          ctx,
          { state: 'state_era' },
        );
      });
    const uncheckedFilterNotice = await rejectDroppedFilters<GazetteSearchParams>(
      {
        base: { application },
        collection: application,
        params,
        queryParam: application === 'BgblAlt' && title === undefined ? 'title' : 'query',
        search: (request) => getRisService().searchGazette(request, ctx, budget),
        total: result.total,
      },
      ctx,
    );
    const filtered = filterMunicipalState ? filterUpperAustria(result) : undefined;
    const hits = filtered?.hits ?? result.hits;
    const total = filtered?.total ?? result.total;
    ctx.log.info('Gazette search completed', {
      application,
      hits: hits.length,
      total,
    });

    ctx.enrich.total(total);
    ctx.enrich({ page: result.page, pageSize: result.pageSize, servedApplication: application });
    if (result.total > (result.page - 1) * result.pageSize + result.hits.length) {
      ctx.enrich({ truncated: true });
    }

    let zeroHit: string | undefined;
    if (total === 0) {
      const fragments = ['0 gazette entries matched.'];
      if (systematicNumber !== undefined) {
        fragments.push(
          'Verify the Gliederungszahl or retry with its four-digit family. Partial compound codes do not match.',
        );
      }
      if (inForceAsOf !== undefined) {
        fragments.push('Verify the date in force, or omit in_force_as_of to search every version.');
      }
      if (number !== undefined) {
        fragments.push(
          "Verify part and year — a 'BGBl. II' number returns nothing when filtered to part1. For a single known number, ris_lookup_citation resolves it directly (and routes pre-2004 numbers to the right era tier).",
        );
      }
      if (number !== undefined && input.part !== undefined) {
        const romanInNumber = /\bI{1,3}\b/.exec(number)?.[0];
        const partRoman = PART_ROMAN[input.part];
        if (romanInNumber !== undefined && partRoman !== undefined && romanInNumber !== partRoman) {
          fragments.push(
            `number names part ${romanInNumber} but the part filter is ${partRoman} — drop one.`,
          );
        }
      }
      if (issuer !== undefined) {
        fragments.push(
          application === 'Vbl'
            ? 'An ordinance-gazette issuer is an exact match — use one of the Einbringer values listed in the issuer description, spelled exactly, with no wildcard.'
            : "issuer names the submitting ministry, and the ministry name at the time of promulgation counts ('BMK' until 2025, not its successor 'BMIMI'). Abbreviations and designations: ris_list_reference topic ministries.",
        );
      }
      if (scope === 'federal' && era === 'postwar') {
        fragments.push(
          'Range served by BgblPdf 1945–2003 (Staats- und Bundesgesetzblatt), which carries full HTML/PDF renditions. Gazette parts I/II/III exist only from 1997 — for an earlier issue use part: pre_1997 rather than part1/part2/part3.',
        );
      }
      if (scope === 'federal' && era === 'imperial') {
        fragments.push(
          'Range served by BgblAlt 1848–1940; pre-1848 gazettes are not in RIS. BgblAlt is metadata-only — hits carry no content_urls, and the scans are ÖNB-hosted, linked as alex_url.',
        );
      }
      if (scope === 'federal' && touchesFederalGap(publishedFrom, publishedTo)) {
        fragments.push(
          'RIS carries no federal gazette for 1941–1944 — BgblAlt ends in 1940 (GBlÖ) and BgblPdf resumes in 1945 (StGBl).',
        );
      }
      if (scope === 'district') {
        fragments.push(
          'District promulgations cover NÖ (2021+), OÖ/Tirol (2022+), Vorarlberg (2022-07+), Burgenland (2023+), Steiermark (2013+); Salzburg districts publish in the Salzburg LGBl. Windows: ris_list_reference topic applications.',
        );
      }
      if (scope === 'municipal' && result.total === 0) {
        fragments.push(
          'Municipal gazettes in RIS currently cover Oberösterreich, Tirol and Vorarlberg. A municipality filter uses the exact RIS spelling.',
        );
      }
      if (isState && series === 'ordinance_gazette') {
        fragments.push(
          "Verordnungsblätter in RIS currently cover Tirol (2022+) — other states' ordinance gazettes are not yet published here.",
        );
      }
      zeroHit = fragments.join(' ');
    }
    const notice = joinNotices(
      served.notice,
      unusedSortDirectionNotice(input, gazetteSortValues(application)),
      bgblAltQueryNotice,
      filtered?.notice,
      phrase.notice,
      result.total === 0
        ? umlautHint({
            query: application === 'BgblAlt' && title !== undefined ? undefined : query,
            title,
          })
        : undefined,
      zeroHit,
      uncheckedFilterNotice,
    );
    if (notice !== undefined) ctx.enrich.notice(notice);

    return { results: hits.map((hit) => toRecord(hit, application)) };
  },

  // format() populates content[] — the markdown twin of structuredContent. Every output
  // field renders here; totals, paging, and the served application ride the enrichment trailer.
  // RIS strings go through escapeMarkdownInline and URLs through markdownLink, so a CommonMark
  // parse reads back the structuredContent value; the heading holds the line-free document
  // number, since a title can span lines and a heading ends at its first.
  format: (result) => {
    if (result.results.length === 0) {
      return [{ type: 'text', text: '_No gazette entries on this page._' }];
    }
    const esc = escapeMarkdownInline;
    const blocks = result.results.map((r) => {
      const lines = [`## ${esc(r.document_number)}`];
      if (r.title !== undefined) lines.push(`**Title:** ${esc(r.title)}`);
      lines.push(`**Document:** ${esc(r.document_number)} (${esc(r.application)})`);
      if (r.promulgation !== undefined) lines.push(`**Promulgation:** ${esc(r.promulgation)}`);
      const facts: string[] = [];
      if (r.gazette_number !== undefined) facts.push(`**Number:** ${esc(r.gazette_number)}`);
      if (r.part !== undefined) facts.push(`**Part:** ${esc(r.part)}`);
      if (r.type !== undefined) facts.push(`**Type:** ${esc(r.type)}`);
      if (r.published !== undefined) facts.push(`**Published:** ${esc(r.published)}`);
      if (r.systematic_number !== undefined) {
        facts.push(`**Gliederungszahl:** ${esc(r.systematic_number)}`);
      }
      if (r.issue !== undefined) facts.push(`**Issue:** ${esc(r.issue)}`);
      if (r.start_page !== undefined) facts.push(`**Start page:** ${esc(r.start_page)}`);
      if (facts.length > 0) lines.push(facts.join(' | '));
      const origin: string[] = [];
      if (r.issuer !== undefined) origin.push(`**Issuer:** ${esc(r.issuer)}`);
      if (r.state !== undefined) origin.push(`**State:** ${esc(r.state)}`);
      if (r.district !== undefined) origin.push(`**District:** ${esc(r.district)}`);
      if (r.district_authority !== undefined) {
        origin.push(`**District authority:** ${esc(r.district_authority)}`);
      }
      if (r.municipality !== undefined) origin.push(`**Municipality:** ${esc(r.municipality)}`);
      if (origin.length > 0) lines.push(origin.join(' | '));
      if (r.short_title !== undefined) lines.push(`**Short title:** ${esc(r.short_title)}`);
      lines.push(`**Binding:** ${r.binding}`);
      if (r.parliamentary_materials)
        lines.push(`**Parliamentary materials:** ${renderFields(r.parliamentary_materials)}`);
      if (r.eli !== undefined) lines.push(`**ELI:** ${markdownLink(r.eli, r.eli)}`);
      if (r.celex_references.length > 0) {
        lines.push(`**CELEX:** ${r.celex_references.map(esc).join(', ')}`);
      }
      if (r.authentic_pdf_url !== undefined) {
        lines.push(`**Authentic PDF:** ${markdownLink(r.authentic_pdf_url, r.authentic_pdf_url)}`);
      }
      if (r.alex_url !== undefined) {
        lines.push(`**ÖNB scan:** ${markdownLink(r.alex_url, r.alex_url)}`);
      }
      const urls = renditionLinks(r.content_urls);
      if (urls.length > 0) lines.push(`**Text:** ${urls.join(' · ')}`);
      if (r.document_url !== undefined) {
        lines.push(`**RIS view:** ${markdownLink(r.document_url, r.document_url)}`);
      }
      return lines.join('\n');
    });
    return [{ type: 'text', text: blocks.join('\n\n') }];
  },
});
