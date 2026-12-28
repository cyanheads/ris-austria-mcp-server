/**
 * @fileoverview ris_search_case_law — search Austrian case law (Judikatur) in one
 * court/tribunal application per call across the 17 court codes, including the
 * Parteien-Transparenz-Senat (upts), which the service routes to the Sonstige controller.
 * The full court-conditional filter matrix is guarded locally before any upstream call,
 * and decision_kind / subject_area / dsk and pvak issuing_body values are validated against the
 * static reference tables — RIS silently ignores unknown params, so local strictness is the
 * only safety.
 * @module mcp-server/tools/definitions/ris-search-case-law
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline, markdownLink } from '@cyanheads/mcp-ts-core/utils';

import { getServerConfig } from '@/config/server-config.js';
import { withoutCaseLabel } from '@/services/ris/case-number.js';
import {
  COURTS_WITHOUT_DECISION_KIND,
  JUSTIZ_SUBJECT_AREA_HANDBOOK_SPELLINGS,
  RIS_CHANGED_SINCE_INTERVALS,
  RIS_COURTS,
  RIS_DECISION_KINDS,
  RIS_ISSUING_BODIES,
  RIS_JUSTIZ_SUBJECT_AREAS,
  RIS_STATES,
} from '@/services/ris/reference/index.js';
import {
  type CaseLawSearchParams,
  type ChangedSinceCode,
  INDEX_COURTS,
  type RisCourtCode,
  type RisStateCode,
} from '@/services/ris/request-builder.js';
import { getRisService, type SharedSearchBudget } from '@/services/ris/ris-service.js';
import type { RisHeadnoteDecision, RisHit, RisJudikaturMetadata } from '@/services/ris/types.js';

import { rejectDroppedFilters } from './_dropped-filters.js';
import {
  delimitedArticleAdvice,
  escapedNoticeTrailer,
  failSearchError,
  filterText,
  foldCodeCase,
  foldQuery,
  foldStateNames,
  isoDateString,
  joinNotices,
  localRejectionRecovery,
  pageSizeParam,
  recordInputFold,
  renditionLinks,
  reversedWindowNotice,
  rewriteNormArticles,
  rewriteUnsupportedParam,
  SORT_DIRECTION_DESCRIPTION,
  searchRefusalAdvice,
  servePageSize,
  todayInAustria,
  type UnsupportedParam,
  umlautHint,
  unusedSortDirectionNotice,
} from './_shared.js';

const COURT_CODES = RIS_COURTS.map((c) => c.code) as [RisCourtCode, ...RisCourtCode[]];
const STATE_CODES = RIS_STATES.map((s) => s.code) as [RisStateCode, ...RisStateCode[]];
const CHANGED_SINCE_CODES = RIS_CHANGED_SINCE_INTERVALS.map((i) => i.code) as [
  ChangedSinceCode,
  ...ChangedSinceCode[],
];

/** Courts whose RIS search schema carries no Entscheidungsart (decision_kind) parameter. */
const NO_DECISION_KIND = new Set<string>(COURTS_WITHOUT_DECISION_KIND);

/** Compare calendar days in Vienna. A leap day in the prior year remains within the window. */
function withinEvaluationWindow(end: string): boolean {
  const today = todayInAustria();
  return end >= `${Number(today.slice(0, 4)) - 1}${today.slice(4)}`;
}

/** First 4-digit year in a court's documented coverage window, when one is stated. */
function coverageStartYear(window: string | null): number | undefined {
  const match = window === null ? null : /\d{4}/.exec(window);
  return match ? Number.parseInt(match[0], 10) : undefined;
}

/**
 * A request-builder rejection restated with the `court` value the caller sent and the input
 * field it belongs to. Every court-conditional filter is already refused by the local guards
 * below, so `sort_by` under normenliste is the one combination that gets this far; anything
 * else returns `undefined` and keeps the builder's own message rather than inventing a cause.
 */
function callerFacingRejection(
  rejected: UnsupportedParam,
  court: RisCourtCode,
): string | undefined {
  if (rejected.param !== 'sortBy' || court !== 'normenliste') return;
  return "sort_by is not available for court 'normenliste' — the VwGH norm index lists laws rather than decisions, so it carries no decision date or case number to sort on. Drop sort_by, or search court: 'vwgh' for the decisions themselves.";
}

/** The `sort_by` values, named again by the notice for a `sort_direction` sent without one. */
const SORT_VALUES = ['decision_date', 'case_number'] as const;

const ContentUrlsSchema = z
  .object({
    xml: z.string().optional().describe('XML rendition URL.'),
    html: z.string().optional().describe('HTML rendition URL.'),
    pdf: z.string().optional().describe('PDF rendition URL (the only rendition for upts).'),
    rtf: z.string().optional().describe('RTF rendition URL.'),
  })
  .describe('Rendition URLs of the main document.');

/**
 * The identity of a law, for the one court code that indexes laws rather than deciding
 * cases. Grouped rather than flattened onto the record: these four fields exist only under
 * `court: normenliste`, they would need a `norm_` prefix each to avoid reading as decision
 * attributes (`type` beside `decision_type`, a `title` no decision has), and the object's
 * presence is a single check that tells a caller which kind of record it holds.
 */
const NormIndexSchema = z
  .object({
    title: z
      .string()
      .optional()
      .describe(
        'Full title of the law as the index records it (Titel) — often several lines, carrying the parliamentary references and originating gazette.',
      ),
    abbreviation: z
      .string()
      .optional()
      .describe(
        'Citable short form the VwGH uses for the law, e.g. "DSG 2000", "HlG 1989", "KFGNov 21te".',
      ),
    type: z
      .string()
      .optional()
      .describe('Norm type code (BG, V, K, …) — glossary: ris_list_reference topic law_types.'),
    reference: z
      .string()
      .optional()
      .describe(
        'Promulgation reference of the law (Fundstelle), e.g. "BGBl I 165/1999" — resolve it with ris_search_gazette or ris_lookup_citation.',
      ),
  })
  .describe(
    'The law this record indexes. Present only for court normenliste (the VwGH norm index); absent for the sixteen deciding courts, whose records describe a decision instead.',
  );

/** One decision a headnote covers, returned under `include_decisions`. */
const HeadnoteDecisionSchema = z
  .object({
    case_number: z
      .string()
      .optional()
      .describe(
        'Geschäftszahl as the list writes it, e.g. "6 Ob 56/21k" — spaced where case_numbers may join it; the case_number filter takes either form.',
      ),
    court_name: z
      .string()
      .optional()
      .describe('Deciding court (Gericht) as RIS writes it, e.g. "OGH", "OLG Wien".'),
    decision_date: z.string().optional().describe('Decision date (Entscheidungsdatum).'),
    decision_kind: z
      .string()
      .optional()
      .describe('Decision kind (Entscheidungsart), where RIS tags one.'),
    annotation: z
      .string()
      .optional()
      .describe(
        'What this decision added to the headnote (Anmerkung): Beisätze with their T numbers, e.g. "Beisatz: … (T1)", and journal references, one per line.',
      ),
    document_url: z
      .string()
      .optional()
      .describe(
        'RIS web view of the decision text — pass it to ris_get_document as document_url. Absent where RIS lists the decision without a link to its text.',
      ),
  })
  .describe('One decision the headnote covers.');

export const CaseLawRecordSchema = z
  .object({
    document_number: z
      .string()
      .describe(
        'Technical RIS document number (e.g. JFT_…, DSBT_20251114_…, UPTS_…) — pass together with the court value (as application) to ris_get_document.',
      ),
    court: z
      .string()
      .describe(
        'RIS application code of the deciding body (e.g. Vfgh, Justiz, Upts) — use as the application argument of ris_get_document.',
      ),
    organ: z
      .string()
      .optional()
      .describe('Issuing body name (Organ), e.g. "Verfassungsgerichtshof".'),
    senate: z.string().optional().describe('Deciding senate on GBK records (Senat).'),
    discrimination_ground: z
      .string()
      .optional()
      .describe('German discrimination ground label on GBK records (Diskriminierungsgrund).'),
    discrimination_conduct: z
      .string()
      .optional()
      .describe(
        'RIS description of the conduct at issue on GBK records (Diskriminierungstatbestand).',
      ),
    case_numbers: z
      .array(z.string().describe('One Geschäftszahl.'))
      .describe(
        'Case numbers (Geschäftszahl), one per element in upstream order — a headnote lists every decision it covers, the leading decision first. Pass a value back as case_number to find that decision.',
      ),
    decision_date: z.string().optional().describe('Decision date (Entscheidungsdatum).'),
    decision_type: z
      .string()
      .optional()
      .describe(
        "Document kind: 'Rechtssatz' (headnote) or 'Text' (full decision text). One decision may appear as several headnote documents plus one text document sharing a Geschäftszahl.",
      ),
    decision_kind: z
      .string()
      .optional()
      .describe('Decision kind (Entscheidungsart — Erkenntnis, Beschluss, …), where tagged.'),
    party: z
      .string()
      .optional()
      .describe('Political party the decision concerns (upts decisions only).'),
    summary: z.string().optional().describe('Short summary (Kurzinformation), where present.'),
    guiding_principle: z
      .string()
      .optional()
      .describe(
        'Guiding legal principle / headnote (Leitsatz) — the abstracted rule the decision establishes. Present chiefly on Rechtssatz (headnote) documents, mostly VfGH.',
      ),
    evaluation_pending: z
      .literal(true)
      .optional()
      .describe(
        'Present when RIS marks this VwGH decision as awaiting classification. Its citations, subject indexes and keywords may be missing.',
      ),
    norms_cited: z
      .array(z.string().describe('One cited norm in RIS format, e.g. "DSG §1".'))
      .describe(
        'Norms the decision cites — copy an entry verbatim into the norm filter to find sibling case law.',
      ),
    beachte: z
      .string()
      .optional()
      .describe(
        'RIS source note for this decision or headnote. Depending on the court it may cite joined cases, commentary or the source of the metadata.',
      ),
    keywords: z.string().optional().describe('Keywords (Schlagworte), where present.'),
    indexes: z
      .array(z.string().describe('One Systematik index entry, e.g. "10/10 Datenschutz".'))
      .describe(
        'Systematik classification entries (Indizes) — the same taxonomy ris_search_legislation filters on, so an entry copied here finds the consolidated law around the decision. Carried by vfgh, vwgh, lvwg, uvs, umse, and normenliste; empty for the rest.',
      ),
    state: z
      .string()
      .optional()
      .describe(
        'Bundesland whose administrative court decided (lvwg and uvs records) — the German name, e.g. "Tirol".',
      ),
    note: z
      .string()
      .optional()
      .describe(
        'Annotation (Anmerkung) — a renaming or lifecycle note on a normenliste law, an editorial note on a justiz or dsk decision.',
      ),
    reported_in: z
      .string()
      .optional()
      .describe(
        'Where a justiz decision text is reported (Fundstelle): law-journal and official-collection cites as RIS writes them, " = " between publications, e.g. "SZ 2024/16" or "JBl 2011,472 (Hoinkes-Wilfingseder)". They name journal pages, not RIS documents, so ris_lookup_citation does not resolve them. Present only on justiz records that carry one.',
      ),
    norm_index: NormIndexSchema.optional(),
    collection_number: z
      .string()
      .optional()
      .describe('Official collection number (VfSlg/VwSlg/UVS Sammlungsnummer), where assigned.'),
    rechtssatz_numbers: z
      .array(z.string().describe('One Rechtssatz number, e.g. "RS0022961".'))
      .optional()
      .describe(
        'Rechtssatz numbers (Rechtssatznummern) of a justiz headnote — RS… for the OGH; RW…, RI…, RL…, RG…, and longer prefixes for the Oberlandesgerichte and Landesgerichte — the number decisions and commentaries cite it by ("RIS-Justiz RS0022961"). Pass one as query with court justiz and decision_type full_text to find the decision texts citing it. Present only on justiz Rechtssatz records; decision texts and other courts carry none.',
      ),
    rechtssatz_ordinal: z
      .string()
      .optional()
      .describe(
        'Ordinal of a VwGH headnote within its decision (Rechtssatznummer), the number citations write after the Geschäftszahl: "3" in "Ra 2023/21/0160 RS 3". It matches the last digits of the document number (…L03); the ECLI’s final number is a separate sequence. ris_lookup_citation resolves such a cite to its headnote. Present only on vwgh Rechtssatz records; decision texts and other courts carry none.',
      ),
    legal_areas: z
      .array(z.string().describe('One legal area, e.g. "Zivilrecht".'))
      .optional()
      .describe(
        'Legal area (Rechtsgebiet) of a justiz record as RIS writes it: Zivilrecht (civil) or Strafrecht (criminal), the values the legal_area filter selects. Present only on justiz records that carry one.',
      ),
    subject_areas: z
      .array(z.string().describe('One Fachgebiet value, e.g. "Datenschutzrecht".'))
      .optional()
      .describe(
        'Subject areas (Fachgebiete) RIS tags a justiz decision text with, in upstream order — the values the subject_area filter selects. Present only on tagged justiz decision texts; headnotes and untagged texts carry none.',
      ),
    ecli: z.string().optional().describe('European Case Law Identifier, where assigned.'),
    decision_url: z
      .string()
      .optional()
      .describe('RIS web view of the complete decision (GesamteEntscheidungUrl).'),
    headnotes_url: z
      .string()
      .optional()
      .describe('RIS web view of the decision’s headnotes (RechtssaetzeUrl).'),
    legal_force_note: z
      .string()
      .optional()
      .describe('Challenge / legal-force note (Anfechtung), where present.'),
    content_urls: ContentUrlsSchema,
    decisions: z
      .array(HeadnoteDecisionSchema)
      .optional()
      .describe(
        'Every decision the headnote covers (Entscheidungstexte), in RIS order, with the annotation each one added. Present only with include_decisions, on headnotes that list them (justiz, vfgh, and verg).',
      ),
  })
  .describe(
    'One document from the selected court — a decision (headnote or full text), or, under court normenliste, one law of the VwGH norm index (see norm_index).',
  );

export type CaseLawRecord = z.infer<typeof CaseLawRecordSchema>;

/** Pick the four core rendition URLs off a normalized hit. */
function pickContentUrls(hit: RisHit): CaseLawRecord['content_urls'] {
  const { html, pdf, rtf, xml } = hit.contentUrls;
  return {
    ...(xml !== undefined && { xml }),
    ...(html !== undefined && { html }),
    ...(pdf !== undefined && { pdf }),
    ...(rtf !== undefined && { rtf }),
  };
}

/**
 * The law a Judikatur hit indexes, or `undefined` when the hit is a decision. Only the
 * Normenliste node carries these four; every other court leaves all of them absent.
 */
function pickNormIndex(md: RisJudikaturMetadata): CaseLawRecord['norm_index'] {
  const normIndex = {
    ...(md.title !== undefined && { title: md.title }),
    ...(md.abbreviation !== undefined && { abbreviation: md.abbreviation }),
    ...(md.normType !== undefined && { type: md.normType }),
    ...(md.reference !== undefined && { reference: md.reference }),
  };
  return Object.keys(normIndex).length > 0 ? normIndex : undefined;
}

/** A headnote's decisions in the tool's field names. */
function pickDecisions(
  decisions: readonly RisHeadnoteDecision[],
): NonNullable<CaseLawRecord['decisions']> {
  return decisions.map((d) => ({
    ...(d.caseNumber !== undefined && { case_number: d.caseNumber }),
    ...(d.courtName !== undefined && { court_name: d.courtName }),
    ...(d.decisionDate !== undefined && { decision_date: d.decisionDate }),
    ...(d.decisionKind !== undefined && { decision_kind: d.decisionKind }),
    ...(d.annotation !== undefined && { annotation: d.annotation }),
    ...(d.documentUrl !== undefined && { document_url: d.documentUrl }),
  }));
}

/**
 * Map a normalized RIS hit (Judikatur, or Sonstige for upts) to the tool's record shape. A
 * headnote's decisions are left out unless `includeDecisions`: one can list over 200.
 */
export function toRecord(
  hit: RisHit,
  fallbackApplication: string,
  { includeDecisions = false }: { includeDecisions?: boolean } = {},
): CaseLawRecord {
  const base: CaseLawRecord = {
    case_numbers: [],
    content_urls: pickContentUrls(hit),
    court: hit.application ?? fallbackApplication,
    document_number: hit.documentNumber,
    indexes: [],
    norms_cited: [],
    ...(hit.organ !== undefined && { organ: hit.organ }),
  };
  const md = hit.metadata;
  if (md.controller === 'Judikatur') {
    const normIndex = pickNormIndex(md);
    return {
      ...base,
      case_numbers: [...md.caseNumbers],
      ...(md.beachte !== undefined && { beachte: md.beachte }),
      ...(md.collectionNumber !== undefined && { collection_number: md.collectionNumber }),
      ...(md.decisionDate !== undefined && { decision_date: md.decisionDate }),
      ...(md.decisionKind !== undefined && { decision_kind: md.decisionKind }),
      ...(md.decisionDocumentType !== undefined && { decision_type: md.decisionDocumentType }),
      ...(md.decisionUrl !== undefined && { decision_url: md.decisionUrl }),
      ...(md.discriminationConduct !== undefined && {
        discrimination_conduct: md.discriminationConduct,
      }),
      ...(md.discriminationGround !== undefined && {
        discrimination_ground: md.discriminationGround,
      }),
      ...(md.ecli !== undefined && { ecli: md.ecli }),
      ...(md.headnotesUrl !== undefined && { headnotes_url: md.headnotesUrl }),
      ...(md.evaluationPending && { evaluation_pending: md.evaluationPending }),
      indexes: [...md.indexes],
      ...(md.keywords !== undefined && { keywords: md.keywords }),
      ...(md.legalAreas.length > 0 && { legal_areas: [...md.legalAreas] }),
      ...(md.legalForceNote !== undefined && { legal_force_note: md.legalForceNote }),
      ...(md.note !== undefined && { note: md.note }),
      ...(normIndex !== undefined && { norm_index: normIndex }),
      norms_cited: [...md.normsCited],
      ...(md.rechtssatzNumbers !== undefined && {
        rechtssatz_numbers: [...md.rechtssatzNumbers],
      }),
      ...(md.rechtssatzOrdinal !== undefined && { rechtssatz_ordinal: md.rechtssatzOrdinal }),
      ...(md.reportedIn !== undefined && { reported_in: md.reportedIn }),
      ...(md.senate !== undefined && { senate: md.senate }),
      ...(md.state !== undefined && { state: md.state }),
      ...(md.subjectAreas !== undefined && { subject_areas: [...md.subjectAreas] }),
      ...(md.summary !== undefined && { summary: md.summary }),
      ...(md.guidingPrinciple !== undefined && { guiding_principle: md.guidingPrinciple }),
      ...(includeDecisions &&
        md.decisions !== undefined && { decisions: pickDecisions(md.decisions) }),
    };
  }
  if (md.controller === 'Sonstige') {
    return {
      ...base,
      case_numbers: [...md.caseNumbers],
      ...(md.decisionDate !== undefined && { decision_date: md.decisionDate }),
      ...(md.keywords !== undefined && { keywords: md.keywords }),
      norms_cited: [...md.normsCited],
      ...(md.party !== undefined && { party: md.party }),
      ...(md.summary !== undefined && { summary: md.summary }),
    };
  }
  return base;
}

export const risSearchCaseLaw = tool('ris_search_case_law', {
  title: 'Search Austrian Case Law',
  description:
    'Search Austrian case law (Judikatur) in ONE court or tribunal per call — court is required: vfgh (Constitutional Court), vwgh (Supreme Administrative Court), justiz (ordinary courts incl. OGH, selected decisions), bvwg (federal administrative), lvwg (state administrative), dsk (data protection authority), normenliste (VwGH norm index), dok, pvak, gbk, verg, upts (party transparency), and the historical uvs, asylgh, ubas, umse, bks. Cross-court research is one call per court (calls are cheap); historical bodies are closed windows with successors — codes, windows, and Geschäftszahl examples: ris_list_reference topic courts. Filter by full-text query, cited norm ("DSG §1", "DSGVO Art32" — the highest-value filter), exact case_number (Geschäftszahl), decision date range, decision_type (headnote vs full text), decision_kind, or the court-conditional filters: issuing_body (dsk/dok/pvak/verg), court_name/legal_area/subject_area (justiz), state (lvwg/uvs), party (upts), commission/senate/discrimination_ground (gbk), subject_law (bks), collection_number (vfgh/vwgh/uvs), index (vfgh/vwgh/uvs/normenliste). For a known Geschäftszahl, ECLI, or VfSlg/VwSlg cite, ris_lookup_citation resolves it directly.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    court: foldCodeCase(z.enum(COURT_CODES), {
      definition: 'ris_search_case_law',
      field: 'court',
    }).describe(
      'Which court/tribunal application to search — one per call. Codes, coverage windows, and successor mapping: ris_list_reference topic courts.',
    ),
    query: filterText
      .optional()
      .describe(
        'Full-text search over decisions (Suchworte). Boolean UND/ODER/NICHT (AND/OR/NOT are not operators here), quoted phrases (paired typographic quotes such as „…“ and «…» in full text are searched as straight double quotes with a notice), trailing-only * wildcard. Omit to leave unfiltered ("" reads as omitted; whitespace-only values are rejected). Write umlauts as ä, ö or ü. RIS ignores letter case and treats ss and ß alike.',
      ),
    norm: filterText
      .optional()
      .describe(
        'Cited-provision filter (Norm) — "DSG §1", "DSGVO Art32", "GewO 1994 §129", matching the format returned in norms_cited; token order and periods do not matter. An article in any spelling ("DSGVO Art6", "Art. 6 DSGVO", "Artikel 6 MRK") is searched under all three RIS indexes (Art6, Art 6, Artikel 6), joined by ODER, and the notice names that expression; a value carrying ( ) or " is sent as written. Combine terms with UND/ODER/NICHT (AND and OR match as words here). VwGH decisions awaiting evaluation lack cited norms. The first page reports court-wide pending coverage for recent windows. Omit to leave unfiltered ("" reads as omitted; whitespace-only values are rejected). Write umlauts as ä, ö or ü. RIS ignores letter case and treats ss and ß alike.',
      ),
    index: filterText
      .optional()
      .describe(
        'Subject index (Index), only on vfgh, vwgh, uvs and normenliste. Copy a phrase from indexes. Labels vary by court: "10/10 Datenschutz" on vwgh, "10/10 Grundrechte, Datenschutz, Auskunftspflicht" on vfgh. "10/10" or "Datenschutz" works on both. Decisions awaiting classification may be missing. Omit to leave unfiltered ("" reads as omitted; whitespace-only values are rejected).',
      ),
    case_number: filterText
      .optional()
      .describe(
        'Exact Geschäftszahl — returns that decision’s documents. With spelling folds enabled, a leading GZ, GZ: or GZ. label is dropped and the notice names the number searched. Formats differ per court (examples: ris_list_reference topic courts). Not available for normenliste. Omit to leave unfiltered ("" reads as omitted; whitespace-only values are rejected).',
      ),
    decision_type: z
      .enum(['headnote', 'full_text', 'all'])
      .default('all')
      .describe(
        'Search headnotes (Rechtssätze), full decision texts (Entscheidungstexte), or both (all, the default). Not available for gbk, upts, or normenliste.',
      ),
    decided_from: isoDateString
      .optional()
      .describe('Earliest decision date (YYYY-MM-DD). Not available for normenliste.'),
    decided_to: isoDateString.optional().describe('Latest decision date (YYYY-MM-DD).'),
    decision_kind: filterText
      .optional()
      .describe(
        'Decision kind (Entscheidungsart) — per-court value sets, validated locally: ris_list_reference topic decision_kinds. No such parameter exists for normenliste, dok, pvak, umse, bks, or upts. On justiz, RIS tags decision texts only, mostly those decided from 2023 on, and no headnotes — reach an untagged decision with query or norm. Omit to leave unfiltered ("" reads as omitted; whitespace-only values are rejected).',
      ),
    collection_number: filterText
      .optional()
      .describe(
        'Official collection number (Sammlungsnummer). vfgh, vwgh, and uvs only, and the accepted form differs: vfgh and uvs store the bare number and match it dotted or undotted ("19632", "19.632"), while vwgh stores the full labelled undotted cite — pass "VwSlg 18000 A/2010", or the space-anchored prefix "VwSlg 18000 *" when the part letter or year is unknown. A bare or dotted number matches nothing under vwgh. Some older vwgh rows are stored in other shapes the prefix misses ("VwSlg 0017 F/1947", "VwSlg. 1485 A/1950", "VwSlg 10414/A"): a wildcard on both sides, "*1485*", reaches them, with decided_from/decided_to spanning the decision year so it does not match every number holding those digits. Omit to leave unfiltered ("" reads as omitted; whitespace-only values are rejected).',
      ),
    issuing_body: filterText
      .optional()
      .describe(
        'Deciding body (EntscheidendeBehoerde) — dsk, dok, pvak, and verg only. dsk: Datenschutzbehoerde (2014+), Datenschutzkommission (up to 2013), or ParlamentarischesDatenschutzkomitee (2025+); pvak: Personalvertretungsaufsichtsbehoerde (2014+) or PersonalvertretungsAufsichtskommission (up to 2013) — dsk and pvak take only these values, in any letter case. dok and verg take the body name as free text: ris_list_reference topic issuing_bodies. Omit to leave unfiltered ("" reads as omitted; whitespace-only values are rejected).',
      ),
    court_name: filterText
      .optional()
      .describe(
        'Filter within the ordinary courts (justiz only) — "OGH", "OLG Wien", "LG Linz". Omit to leave unfiltered ("" reads as omitted; whitespace-only values are rejected).',
      ),
    legal_area: z
      .enum(['civil', 'criminal'])
      .optional()
      .describe(
        'Legal area (Rechtsgebiet, justiz only): civil (Zivilrecht) or criminal (Strafrecht).',
      ),
    subject_area: filterText
      .optional()
      .describe(
        'Subject-area taxonomy filter (Fachgebiet, justiz only) — 39 exact German values like "Datenschutzrecht", validated locally: ris_list_reference topic justiz_subject_areas. RIS tags decision texts only, mostly those decided from 2023 on, and no headnotes — reach an untagged decision with query or norm. A tagged record lists its values in subject_areas. Omit to leave unfiltered ("" reads as omitted; whitespace-only values are rejected).',
      ),
    state: foldStateNames(z.enum(STATE_CODES).optional(), {
      definition: 'ris_search_case_law',
      field: 'state',
    }).describe(
      'Which of the nine state administrative courts/senates to search (lvwg and uvs only).',
    ),
    party: filterText
      .optional()
      .describe(
        'Political party the decision concerns (upts only). Documented values: ÖVP, SPÖ, FPÖ, KPÖ, BZÖ, Team Stronach — the filter is full-text, and further party names appear in live data (e.g. "Wandel"). Omit to leave unfiltered ("" reads as omitted; whitespace-only values are rejected).',
      ),
    commission: z
      .enum(['federal', 'general'])
      .optional()
      .describe(
        'Equal-treatment commission (gbk only): federal (Bundes-Gleichbehandlungskommission) or general (Gleichbehandlungskommission).',
      ),
    senate: z.enum(['I', 'II', 'III']).optional().describe('Commission senate (gbk only).'),
    discrimination_ground: z
      .enum([
        'Alter',
        'EthnischeZugehoerigkeit',
        'Geschlecht',
        'Mehrfachdiskriminierung',
        'Religion',
        'SexuelleOrientierung',
        'Weltanschauung',
      ])
      .optional()
      .describe(
        'Discrimination ground (gbk only): Alter (age), EthnischeZugehoerigkeit (ethnic origin), Geschlecht (gender/sex), Mehrfachdiskriminierung (multiple grounds), Religion (religion), SexuelleOrientierung (sexual orientation), Weltanschauung (worldview/belief). Upstream German enum values, sent verbatim.',
      ),
    subject_law: filterText
      .optional()
      .describe(
        'Media statute the case concerns (Bereich, bks only) — e.g. "ORF-Gesetz", "Privatradiogesetz". Omit to leave unfiltered ("" reads as omitted; whitespace-only values are rejected).',
      ),
    changed_since: z
      .enum(CHANGED_SINCE_CODES)
      .optional()
      .describe(
        'Coarse recency filter — decisions changed in RIS within the interval. For exact windows use ris_track_changes.',
      ),
    sort_by: z
      .enum(SORT_VALUES)
      .optional()
      .describe(
        'Sort column. Default: upstream order. Not available for court: normenliste, which indexes laws rather than decisions.',
      ),
    sort_direction: z
      .enum(['ascending', 'descending'])
      .optional()
      .describe(SORT_DIRECTION_DESCRIPTION),
    include_decisions: z
      .boolean()
      .default(false)
      .describe(
        'Add decisions to each headnote: every decision it covers, with date, text link, and the annotation (Beisatz) that decision added. justiz, vfgh, and verg headnotes list them; other records are unchanged. A long-standing justiz headnote can list over 200, so narrow the search or lower page_size.',
      ),
    page: z.number().int().min(1).optional().describe('1-based result page. Default 1.'),
    page_size: pageSizeParam,
  }),
  inputAliases: { limit: 'page_size' },
  output: z.object({
    results: z
      .array(CaseLawRecordSchema)
      .describe(
        'Matching documents for the requested page — decisions, or indexed laws under court normenliste. Totals and paging in enrichment.',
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
        'The served page size when it differs from page_size; then, when sort_direction came without sort_by, that it was ignored and the sort_by values to use; then, when norm names an article, the expression it was searched as; then phrase conversion and court-wide VwGH pending coverage on recent first-page norm searches; then zero-hit guidance — the likely cause and the concrete next call; or, when the check of a filter made only of symbols could not finish, that RIS may have dropped it. A reversed window (decided_from later than decided_to) is answered without a RIS request: 0 documents, and the swapped bounds to retry with in place of the guidance.',
      ),
  },
  // The notice quotes the caller's norm, which can carry Markdown-active characters (the *
  // wildcard, _, <), so content[] escapes it at render time and reads back structuredContent's.
  enrichmentTrailer: { notice: escapedNoticeTrailer },
  errors: [
    {
      reason: 'court_filter_mismatch',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A court-conditional filter was sent with the wrong court, or case_number/dates/decision_type were sent with normenliste (a norm index, not decisions) — rejected locally before any upstream call; the message names the offending pair.',
      recovery:
        'Drop the filter or switch court: issuing_body → dsk/dok/pvak/verg, court_name/legal_area/subject_area → justiz, state → lvwg/uvs, party → upts, commission/senate/discrimination_ground → gbk, subject_law → bks, collection_number → vfgh/vwgh/uvs, index → vfgh/vwgh/uvs/normenliste. Court codes: ris_list_reference topic courts.',
    },
    {
      reason: 'invalid_query',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A page past the last page of results, or a parameter value that failed validation — decision_kind/subject_area checked locally against the reference tables, issuing_body checked locally against the dsk/pvak value lists, sort_by rejected locally because court normenliste indexes laws rather than decisions, a text filter RIS dropped because its value holds no Latin letter or digit 0–9, such as "!!!", which leaves the search unfiltered by it (the message names the field), or RIS rejected the value in-band (message passed through verbatim, in German, and it does not name the page).',
      recovery:
        'For a page past the end, request a lower page, starting from 1. Otherwise correct the parameter named in the message, or drop it if the court does not support it. Valid court codes, decision types/kinds, and syntax: ris_list_reference (topic: courts, decision_types, decision_kinds, or search_syntax).',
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
      case_number: caseNumber,
      collection_number: collectionNumber,
      court,
      court_name: courtName,
      decided_from: decidedFrom,
      decided_to: decidedTo,
      decision_kind: decisionKind,
      norm,
      party,
      query,
      subject_law: subjectLaw,
    } = input;
    let issuingBody = input.issuing_body;
    const subjectArea =
      input.subject_area === undefined
        ? undefined
        : (JUSTIZ_SUBJECT_AREA_HANDBOOK_SPELLINGS.get(input.subject_area) ?? input.subject_area);

    const mismatch = (message: string) => ctx.fail('court_filter_mismatch', message);

    if (input.index !== undefined && !INDEX_COURTS.has(court)) {
      throw mismatch(
        `index cannot be used with court '${court}' — only vfgh, vwgh, uvs and normenliste support this filter.`,
      );
    }

    if (court === 'normenliste') {
      const rejected: readonly [name: string, value: unknown][] = [
        ['case_number', caseNumber],
        ['decided_from', decidedFrom],
        ['decided_to', decidedTo],
      ];
      const offending = rejected.find(([, value]) => value !== undefined);
      if (offending) {
        throw mismatch(
          `${offending[0]} cannot be used with court 'normenliste' — a norm index, not decisions.`,
        );
      }
    }
    if (
      input.decision_type !== 'all' &&
      (court === 'gbk' || court === 'upts' || court === 'normenliste')
    ) {
      throw mismatch(
        `decision_type '${input.decision_type}' cannot be used with court '${court}' — gbk, upts, and normenliste have no Rechtssatz/Entscheidungstext split.`,
      );
    }
    if (decisionKind !== undefined) {
      if (NO_DECISION_KIND.has(court)) {
        throw mismatch(
          `decision_kind does not apply to court '${court}' — its RIS search schema has no Entscheidungsart parameter (none exists for ${COURTS_WITHOUT_DECISION_KIND.join(', ')}).`,
        );
      }
      const kinds = RIS_DECISION_KINDS.find((entry) => entry.court === court);
      if (kinds && !kinds.values.some((value) => value === decisionKind)) {
        throw ctx.fail(
          'invalid_query',
          `decision_kind '${decisionKind}' is not a valid Entscheidungsart for court '${court}'. Valid values: ${kinds.values.join(' | ')}.`,
          localRejectionRecovery('decision_kind', kinds.values),
        );
      }
    }

    const conditionals: readonly [
      name: string,
      value: unknown,
      allowed: readonly RisCourtCode[],
    ][] = [
      ['collection_number', collectionNumber, ['vfgh', 'vwgh', 'uvs']],
      ['issuing_body', issuingBody, ['dsk', 'dok', 'pvak', 'verg']],
      ['court_name', courtName, ['justiz']],
      ['legal_area', input.legal_area, ['justiz']],
      ['subject_area', subjectArea, ['justiz']],
      ['state', input.state, ['lvwg', 'uvs']],
      ['party', party, ['upts']],
      ['commission', input.commission, ['gbk']],
      ['senate', input.senate, ['gbk']],
      ['discrimination_ground', input.discrimination_ground, ['gbk']],
      ['subject_law', subjectLaw, ['bks']],
    ];
    for (const [name, value, allowed] of conditionals) {
      if (value !== undefined && !allowed.some((code) => code === court)) {
        throw mismatch(
          `${name} applies only to ${allowed.length > 1 ? 'courts' : 'court'} ${allowed.join('/')}, got '${court}'.`,
        );
      }
    }

    if (
      subjectArea !== undefined &&
      !RIS_JUSTIZ_SUBJECT_AREAS.some((area) => area.value === subjectArea)
    ) {
      throw ctx.fail(
        'invalid_query',
        `subject_area '${subjectArea}' is not in the Justiz Fachgebiet taxonomy — the 39 exact German values are listed by ris_list_reference topic justiz_subject_areas.`,
        localRejectionRecovery('subject_area'),
      );
    }
    // dsk and pvak type EntscheidendeBehoerde as a case-sensitive schema enum: match it
    // case-insensitively without surrounding whitespace, send the canonical spelling, and read
    // RIS's no-filter member `Undefined` as an omitted filter. dok and verg take free text.
    if (issuingBody !== undefined && (court === 'dsk' || court === 'pvak')) {
      const application = court === 'dsk' ? 'Dsk' : 'Pvak';
      const values = RIS_ISSUING_BODIES.flatMap((body) =>
        body.application === application ? [body.value] : [],
      );
      const needle = issuingBody.trim().toLowerCase();
      const match = values.find((value) => value.toLowerCase() === needle);
      if (match === undefined && needle !== 'undefined') {
        throw ctx.fail(
          'invalid_query',
          `issuing_body '${issuingBody}' is not a valid EntscheidendeBehoerde for court '${court}'. Valid values: ${values.join(' | ')}.`,
          localRejectionRecovery('issuing_body', values),
        );
      }
      issuingBody = match;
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

    // An article token is searched under every spelling RIS indexes it by.
    const normRewrite = norm === undefined ? undefined : rewriteNormArticles(norm);
    const number =
      caseNumber !== undefined && getServerConfig().foldInputSpellings
        ? withoutCaseLabel(caseNumber)
        : caseNumber;
    if (number !== caseNumber) {
      recordInputFold(
        { definition: 'ris_search_case_law', field: 'case_number' },
        number,
        'in handler',
      );
    }
    const phrase = foldQuery(query);
    const params: CaseLawSearchParams = {
      court,
      ...(phrase.query !== undefined && { query: phrase.query }),
      ...(norm !== undefined && { norm: normRewrite?.expression ?? norm }),
      ...(input.index !== undefined && { index: input.index }),
      ...(number !== undefined && { caseNumber: number }),
      decisionType: input.decision_type,
      ...(decidedFrom !== undefined && { decidedFrom }),
      ...(decidedTo !== undefined && { decidedTo }),
      ...(decisionKind !== undefined && { decisionKind }),
      ...(collectionNumber !== undefined && { collectionNumber }),
      ...(issuingBody !== undefined && { issuingBody }),
      ...(courtName !== undefined && { courtName }),
      ...(input.legal_area !== undefined && { legalArea: input.legal_area }),
      ...(subjectArea !== undefined && { subjectArea }),
      ...(input.state !== undefined && { state: input.state }),
      ...(party !== undefined && { party }),
      ...(input.commission !== undefined && { commission: input.commission }),
      ...(input.senate !== undefined && { senate: input.senate }),
      ...(input.discrimination_ground !== undefined && {
        discriminationGround: input.discrimination_ground,
      }),
      ...(subjectLaw !== undefined && { subjectLaw }),
      ...(input.changed_since !== undefined && { changedSince: input.changed_since }),
      ...(input.sort_by !== undefined && { sortBy: input.sort_by }),
      ...(input.sort_direction !== undefined && { sortDirection: input.sort_direction }),
      ...(input.page !== undefined && { page: input.page }),
      ...(served.pageSize !== undefined && { pageSize: served.pageSize }),
    };

    const courtEntry = RIS_COURTS.find((entry) => entry.code === court);
    // Restate a builder rejection in this tool's vocabulary, then map it and every service
    // failure onto the declared contract so reason + recovery reach the wire (neither
    // carries them on its own).
    const budget: SharedSearchBudget = {};
    const result = await getRisService()
      .searchCaseLaw(params, ctx, budget)
      .catch((err: unknown) => {
        throw failSearchError(
          rewriteUnsupportedParam(err, (rejected) => callerFacingRejection(rejected, court)),
          ctx,
        );
      });
    const uncheckedFilterNotice = await rejectDroppedFilters<CaseLawSearchParams>(
      {
        base: { court, decisionType: input.decision_type },
        collection:
          input.decision_type === 'all' ? court : `${court} (decision_type ${input.decision_type})`,
        params,
        search: (request) => getRisService().searchCaseLaw(request, ctx, budget),
        total: result.total,
      },
      ctx,
    );
    let coverage: string | undefined;
    const placeholder =
      court === 'vwgh' &&
      norm !== undefined &&
      /^(?:"Auswertung in Arbeit!?"|Auswertung in Arbeit!?)$/iu.test(norm.trim());
    if (
      court === 'vwgh' &&
      norm !== undefined &&
      !placeholder &&
      (input.page ?? 1) === 1 &&
      (decidedTo === undefined || withinEvaluationWindow(decidedTo))
    ) {
      // No other filter can establish whether the pending decisions cite this norm.
      try {
        const { total } = await getRisService().searchCaseLaw(
          {
            court,
            norm: '"Auswertung in Arbeit"',
            pageSize: 10,
            ...(decidedFrom !== undefined && { decidedFrom }),
            ...(decidedTo !== undefined && { decidedTo }),
          },
          ctx,
          budget,
        );
        coverage =
          total === 0
            ? 'RIS marks no VwGH decisions in this date window as awaiting evaluation.'
            : `Across the court, RIS marks ${total} VwGH ${total === 1 ? 'decision' : 'decisions'} in this date window as awaiting evaluation. Pending citations are missing from norm searches. To search those texts, use norm: '"Auswertung in Arbeit"' with a full-text query.`;
      } catch (error) {
        // RIS can reject the fixed placeholder after accepting the caller's court and dates.
        if (
          ctx.signal.aborted ||
          !(error instanceof McpError) ||
          error.name === 'AbortError' ||
          error.code === JsonRpcErrorCode.RequestCancelled
        )
          throw error;
        coverage = joinNotices(
          'The court-wide count of VwGH decisions awaiting evaluation is unavailable. A norm search may miss these decisions.',
          searchRefusalAdvice(error),
        );
      }
    }
    ctx.log.info('Case-law search completed', {
      court,
      hits: result.hits.length,
      total: result.total,
    });

    ctx.enrich.total(result.total);
    ctx.enrich({ page: result.page, pageSize: result.pageSize });
    if (result.total > (result.page - 1) * result.pageSize + result.hits.length) {
      ctx.enrich({ truncated: true });
    }

    let zeroHit: string | undefined;
    if (result.total === 0) {
      const fragments = [
        `0 decisions in ${court}. Other courts are separate calls — repeat per court.`,
      ];
      if (caseNumber !== undefined) {
        fragments.push(
          "Geschäftszahl formats differ per court ('Ro 2026/03/0016' = VwGH, 'G 287/2022' = VfGH, '14Os49/26a' = OGH/justiz) — ris_lookup_citation auto-detects the court from the format; examples per court: ris_list_reference topic courts.",
        );
      }
      if (norm !== undefined && !placeholder) {
        fragments.push(
          normRewrite === undefined
            ? (delimitedArticleAdvice(norm) ??
                "norm must match RIS's cited-norm format ('DSG §1', 'DSGVO Art32' style as returned in norms_cited) — run a broader search first and copy the exact string from a result's norms_cited.")
            : "norm matched no norms_cited entry under any of the three spellings — run a broader search first and copy the exact string from a result's norms_cited.",
        );
      }
      const startYear = coverageStartYear(courtEntry?.window ?? null);
      const decidedToYear =
        decidedTo !== undefined ? Number.parseInt(decidedTo.slice(0, 4), 10) : Number.NaN;
      if (startYear !== undefined && !Number.isNaN(decidedToYear) && decidedToYear < startYear) {
        fragments.push(
          `${court} coverage starts ${startYear} — earlier decisions are not in RIS. Windows: ris_list_reference topic courts.`,
        );
      }
      if (courtEntry !== undefined && courtEntry.status === 'historical') {
        fragments.push(
          courtEntry.successor === null
            ? `${court} is historical (${courtEntry.window ?? 'closed window'}) — it ceased deciding and has no direct successor in RIS.`
            : `${court} is historical (${courtEntry.window ?? 'closed window'}) — its successor is ${courtEntry.successor}. Search the successor for current decisions.`,
        );
      }
      if (court === 'dsk' && issuingBody === 'Datenschutzkommission') {
        fragments.push(
          "The Datenschutzkommission arm of dsk is historical (decisions up to 2013) — its successor is the Datenschutzbehoerde. Search issuing_body 'Datenschutzbehoerde' for current decisions.",
        );
      }
      if (court === 'justiz' && (subjectArea !== undefined || decisionKind !== undefined)) {
        fragments.push(
          input.decision_type === 'headnote'
            ? 'Justiz headnotes (Rechtssätze) carry no subject_area or decision_kind tags, so these filters match no headnote — search decision_type full_text or all for the tagged decision texts.'
            : 'No tagged Justiz decision text matched — RIS tags only part of its decision texts with subject_area and decision_kind, mostly those decided from 2023 on, and no headnotes; find untagged decisions with query or norm.',
        );
      }
      zeroHit = fragments.join(' ');
    }
    const notice = joinNotices(
      served.notice,
      unusedSortDirectionNotice(
        input,
        court === 'normenliste' ? [] : SORT_VALUES,
        `court ${court}`,
      ),
      normRewrite?.notice,
      number !== caseNumber ? `case_number searched as ${number}.` : undefined,
      phrase.notice,
      result.total === 0 ? umlautHint({ query, norm }) : undefined,
      coverage,
      zeroHit,
      uncheckedFilterNotice,
    );
    if (notice !== undefined) ctx.enrich.notice(notice);

    const application = courtEntry?.application ?? court;
    return {
      results: result.hits.map((hit) =>
        toRecord(hit, application, { includeDecisions: input.include_decisions }),
      ),
    };
  },

  // format() populates content[] — the markdown twin of structuredContent. Every output
  // field renders here; totals, paging, and notices ride the enrichment trailer. Every RIS string
  // goes through escapeMarkdownInline (array entries one by one, joined by authored separators)
  // and every URL through markdownLink, so a CommonMark parse reads back the structuredContent
  // value. Case numbers hold no line break, so they still name the heading.
  format: (result) => {
    if (result.results.length === 0) {
      return [{ type: 'text', text: '_No decisions on this page._' }];
    }
    const joined = (values: readonly string[], separator: string) =>
      values.map(escapeMarkdownInline).join(separator);
    const labeled = (label: string, value: string) =>
      `**${label}:** ${escapeMarkdownInline(value)}`;
    const blocks = result.results.map((r) => {
      const document = escapeMarkdownInline(r.document_number);
      const lines = [
        `## ${r.case_numbers.length > 0 ? joined(r.case_numbers, ', ') : document}`,
        `**Document:** ${document} (${escapeMarkdownInline(r.court)})`,
      ];
      const facts: string[] = [];
      if (r.organ !== undefined) facts.push(labeled('Organ', r.organ));
      if (r.state !== undefined) facts.push(labeled('State', r.state));
      if (r.decision_date !== undefined) facts.push(labeled('Decided', r.decision_date));
      if (r.decision_type !== undefined) facts.push(labeled('Type', r.decision_type));
      if (r.decision_kind !== undefined) facts.push(labeled('Kind', r.decision_kind));
      if (r.legal_areas !== undefined) {
        facts.push(`**Legal areas:** ${joined(r.legal_areas, ', ')}`);
      }
      if (r.subject_areas !== undefined) {
        facts.push(`**Subject areas:** ${joined(r.subject_areas, ', ')}`);
      }
      if (facts.length > 0) lines.push(facts.join(' | '));
      if (r.senate !== undefined) lines.push(labeled('Senate', r.senate));
      if (r.discrimination_ground !== undefined) {
        lines.push(labeled('Discrimination ground', r.discrimination_ground));
      }
      if (r.discrimination_conduct !== undefined) {
        lines.push(labeled('Discrimination conduct', r.discrimination_conduct));
      }
      if (r.norm_index !== undefined) {
        const norm: string[] = [];
        if (r.norm_index.abbreviation !== undefined) {
          norm.push(labeled('Norm', r.norm_index.abbreviation));
        }
        if (r.norm_index.type !== undefined) norm.push(labeled('Norm type', r.norm_index.type));
        if (r.norm_index.reference !== undefined) {
          norm.push(labeled('Promulgated', r.norm_index.reference));
        }
        if (norm.length > 0) lines.push(norm.join(' | '));
        if (r.norm_index.title !== undefined) lines.push(labeled('Law', r.norm_index.title));
      }
      const identifiers: string[] = [];
      if (r.collection_number !== undefined) {
        identifiers.push(labeled('Collection', r.collection_number));
      }
      if (r.rechtssatz_numbers !== undefined) {
        identifiers.push(`**Rechtssatz numbers:** ${joined(r.rechtssatz_numbers, ', ')}`);
      }
      if (r.rechtssatz_ordinal !== undefined) {
        identifiers.push(labeled('Rechtssatz ordinal', r.rechtssatz_ordinal));
      }
      if (r.ecli !== undefined) identifiers.push(labeled('ECLI', r.ecli));
      if (r.party !== undefined) identifiers.push(labeled('Party', r.party));
      if (identifiers.length > 0) lines.push(identifiers.join(' | '));
      if (r.summary !== undefined) lines.push(escapeMarkdownInline(r.summary));
      if (r.guiding_principle !== undefined) {
        lines.push(labeled('Guiding principle', r.guiding_principle));
      }
      if (r.evaluation_pending) lines.push('**Evaluation pending:** true');
      if (r.norms_cited.length > 0) lines.push(`**Norms:** ${joined(r.norms_cited, '; ')}`);
      if (r.indexes.length > 0) lines.push(`**Index:** ${joined(r.indexes, '; ')}`);
      if (r.beachte !== undefined) lines.push(labeled('Beachte', r.beachte));
      if (r.keywords !== undefined) lines.push(labeled('Keywords', r.keywords));
      if (r.reported_in !== undefined) lines.push(labeled('Reported in', r.reported_in));
      if (r.note !== undefined) lines.push(labeled('Note', r.note));
      if (r.legal_force_note !== undefined) {
        lines.push(labeled('Legal force', r.legal_force_note));
      }
      const links: string[] = [];
      if (r.decision_url !== undefined) links.push(markdownLink('Full decision', r.decision_url));
      if (r.headnotes_url !== undefined) links.push(markdownLink('Headnotes', r.headnotes_url));
      links.push(...renditionLinks(r.content_urls));
      if (links.length > 0) lines.push(`**Links:** ${links.join(' · ')}`);
      // Last in the block: a field line after a list would read as part of its final item.
      if (r.decisions !== undefined) {
        lines.push('**Decisions:**');
        for (const d of r.decisions) {
          const facts: string[] = [];
          if (d.case_number !== undefined) facts.push(labeled('Case', d.case_number));
          if (d.court_name !== undefined) facts.push(labeled('Court', d.court_name));
          if (d.decision_date !== undefined) facts.push(labeled('Decided', d.decision_date));
          if (d.decision_kind !== undefined) facts.push(labeled('Kind', d.decision_kind));
          if (d.document_url !== undefined) {
            facts.push(markdownLink('Decision text', d.document_url));
          }
          if (d.annotation !== undefined) facts.push(labeled('Annotation', d.annotation));
          lines.push(`- ${facts.join(' | ')}`);
        }
      }
      return lines.join('\n');
    });
    return [{ type: 'text', text: blocks.join('\n\n') }];
  },
});
