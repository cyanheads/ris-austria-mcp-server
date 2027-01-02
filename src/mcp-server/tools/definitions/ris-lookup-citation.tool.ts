/**
 * @fileoverview ris_lookup_citation — the deterministic citation resolver. Parses one
 * Austrian legal citation, classifies it into one of four routes (norm, gazette, case
 * number, collection number), and routes it to the owning search application with a
 * deterministic filter, returning the single best-matching document. An RIS ELI link names its
 * document outright, so it is read ahead of classification into the norm or gazette route.
 *
 * The core contract: unparseable OR unresolvable input is a `{ found: false, kind, guidance }`
 * RESULT, never a throw — the agent self-corrects from structured guidance better than from
 * an exception (fleet precedent: eur-lex lookup_celex, pubmed/courtlistener lookup_citation).
 * Failed upstream searches carry their own error and recovery. A service `ValidationError`
 * during a routed lookup is a failed deterministic filter = no resolution = `found: false`,
 * not an error.
 *
 * The resolved record is produced by the corresponding search tool's own record mapper, so an
 * agent chaining a resolved citation sees exactly the shape that tool returns.
 * @module mcp-server/tools/definitions/ris-lookup-citation
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline, markdownLink } from '@cyanheads/mcp-ts-core/utils';

import {
  type CaseNumberMatch,
  matchCaseNumber,
  type SheetlessNumber,
  searchedCaseNumber,
  withoutCaseLabel,
  withoutSheetNumbers,
} from '@/services/ris/case-number.js';
import { dropClosingMarks } from '@/services/ris/closing-marks.js';
import { composeText } from '@/services/ris/compose-text.js';
import { type DocumentLink, readDocumentLink } from '@/services/ris/document-link.js';
import {
  comparableLawName,
  type LawNameStanding,
  type LawPair,
  lawNameStanding,
  matchesFederalAbbreviation,
  matchesLawPair,
  matchShortLawName,
  normalizeGenitiveLawTitle,
  originalGazetteYear,
  pairAbbreviationCompatible,
  pairCompatible,
  readLawName,
  readLawPair,
  readShortLawName,
  type ShortLawName,
  splitTrailingYear,
  withYear,
} from '@/services/ris/law-title.js';
import { RIS_COURTS, RIS_STATES } from '@/services/ris/reference/index.js';
import type {
  GazetteApplication,
  GazetteSearchParams,
  LegislationApplication,
  LegislationSearchParams,
  RisCourtCode,
  RisStateCode,
} from '@/services/ris/request-builder.js';
import { getRisService, type SharedSearchBudget } from '@/services/ris/ris-service.js';
import { normalizeSpelledGazettes } from '@/services/ris/spelled-gazette.js';
import {
  ARTIKEL,
  ATTACHED_SUB_PROVISION_TOKEN,
  ORDINAL_JOIN,
  ORDINAL_SUB_PROVISION_NOUN,
  ORDINAL_WORD,
  PAREN_ABSATZ,
  ROMAN_ARTIKEL_NUMBER,
  readSpelledOut,
  romanToArabic,
  SPELLED_PROVISION,
  SUB_PROVISION_NOUN,
  SUB_PROVISION_TOKEN,
  subProvisionSpans,
  WORD_JOINER,
  WORD_SUB_PROVISION_TOKEN,
} from '@/services/ris/sub-provisions.js';
import type { RisHit, RisSearchResult } from '@/services/ris/types.js';

import {
  failApiError,
  foldCodeCase,
  foldStateNames,
  isoDateString,
  isRealCalendarDate,
  isUnretryableUpstream,
  renderFields,
  searchRefusalAdvice,
  todayInAustria,
  umlautSpelling,
  unretryableUpstreamData,
  WEB_URL,
} from './_shared.js';
import { toRecord as toCaseLawRecord } from './ris-search-case-law.tool.js';
import { toRecord as toGazetteRecord } from './ris-search-gazette.tool.js';
import { toRecord as toLegislationRecord } from './ris-search-legislation.tool.js';

/**
 * Courts a Geschäftszahl can be looked up in. `normenliste` indexes norms rather than
 * decisions, so the request builder rejects a case-number filter there — and that local
 * rejection is one `runSearch` maps to a not-resolved `null`, which would report an
 * impossible court hint as a citation miss. Rejecting it at the input schema instead keeps
 * `found: false` meaning only "valid citation, no document".
 */
const CASE_NUMBER_COURT_CODES = RIS_COURTS.filter((c) => c.code !== 'normenliste').map(
  (c) => c.code,
) as [RisCourtCode, ...RisCourtCode[]];
const STATE_CODES = RIS_STATES.map((s) => s.code) as [RisStateCode, ...RisStateCode[]];
const COURT_APPLICATION = new Map<string, string>(RIS_COURTS.map((c) => [c.code, c.application]));

/** Resolve a court code to its RIS `Applikation` value (falls back to the code). */
function courtApplication(code: RisCourtCode): string {
  return COURT_APPLICATION.get(code) ?? code;
}

/* ------------------------------------------------------------------------------------ */
/* Citation parsing (deterministic, offline)                                             */
/* ------------------------------------------------------------------------------------ */

/** A citation classified into one of the four resolvable routes. */
type CitationKind = 'case_number' | 'collection_number' | 'gazette' | 'norm';

/**
 * Line breaks inside a citation (one copied across a wrapped line), read as a space before any
 * parsing. Several parsers end on `.*$`, and `.` stops at a line break, so a citation carrying
 * one made them rescan the rest of it from every position tried — quadratic in its length.
 */
const LINE_BREAKS = /[\n\r\p{Zl}\p{Zp}]+/gu;

/**
 * The Bundesland suffix RIS writes on a state gazette cited in a federal record's Stammnorm or
 * Novellen organ ("LGBlNÖ Nr. 72/2016", "LGBlBgld. Nr. 3/1976", "LGBlW. Nr. 10/1970"), per state —
 * probed on BrKons 2026-11-09. Keyed lowercase; the suffix matches in any case.
 */
const STATE_BY_ORGAN_SUFFIX = new Map<string, RisStateCode>([
  ['bgld', 'burgenland'],
  ['ktn', 'kaernten'],
  ['nö', 'niederoesterreich'],
  ['oö', 'oberoesterreich'],
  ['sbg', 'salzburg'],
  ['stmk', 'steiermark'],
  ['tir', 'tirol'],
  ['vbg', 'vorarlberg'],
  ['w', 'wien'],
]);
/** A state gazette whose organ carries its Bundesland — a suffix ending before any letter. */
const STATE_ORGAN = new RegExp(
  String.raw`\bLGBl(${[...STATE_BY_ORGAN_SUFFIX.keys()].join('|')})(?![A-Za-zÄÖÜäöüß])`,
  'i',
);
/** Gazette prefixes that signal a promulgation citation (federal, imperial, or state). */
const GAZETTE_PREFIX = new RegExp(
  String.raw`\b(?:BGB[lI]|RGBl|StGBl|LGBl)\b|GBl[ÖO]|${STATE_ORGAN.source}`,
  'i',
);
/** A letter, optionally after an ordinal — digits and a dot ("1. COVID-19-JuBG", "7.ZPMRK"). */
const ORDINAL_LED_WORD = String.raw`(?:\d+\.\s?)?[A-Za-zÄÖÜäöüß]`;
/**
 * The start of a law abbreviation: a letter, optionally after an ordinal. Only an ordinal may
 * lead, so a bare number or case number never reads as a law, and an ordinal before a whole
 * month name is a date ("12. Mai", "3.Juli 2020"), never a law either. A month that runs on
 * into a longer or hyphenated word is part of a title ("1. Mai-Gesetz").
 */
const ABBREVIATION_START = String.raw`(?!\d+\.\s?(?:Jänner|Januar|Feber|Februar|März|April|Mai|Juni|Juli|August|September|Oktober|November|Dezember)(?![A-Za-zÄÖÜäöüß-]))${ORDINAL_LED_WORD}`;
/**
 * A bare law abbreviation or short title (whole-law reference) — words joined by spaces or
 * hyphens, an optional trailing year. A hyphen may end a word before "und", as German suspends
 * it ("Steuer- und Zollkoordination 2004").
 */
const BARE_ABBREVIATION = new RegExp(
  String.raw`^${ABBREVIATION_START}[A-Za-zÄÖÜäöüß.]*(?:(?:-\s(?=und\s)|[-\s])[A-Za-zÄÖÜäöüß0-9]+)*$`,
);
/**
 * An abbreviation-first §/Artikel number: digits and a letter suffix, written compact in either
 * case ("3a", "1330A") or after a space in lowercase only ("448 b"). A spaced capital is the
 * next token — "Z" opening "Z 2", or an OGH index letter ("ABGB §1330 A") — never part of the
 * number.
 */
const SECTION_SUFFIX = /[a-zA-Z]|\s(?!z\.?\s*\d)[a-z]/y;
const STANDALONE_SUFFIX = /\s?[a-zA-Z]/y;
/**
 * A section-first §/Artikel number: a letter suffix after a space joins in either case ("Art 15 A
 * B-VG" → 15A), since the law follows and an index letter has nowhere else to go — except a "Z"
 * or "z" opening a Ziffer ("§ 4 Z 2 DSG", "§ 2 z 5b PartG"), which is a sub-provision.
 */
const SECTION_FIRST_NUMBER = String.raw`\d+(?:[a-zA-Z]|\s(?![Zz]\.?\s*\d)[a-zA-Z])?`;
/** A sub-provision token on its own. */
const SUB_PROVISION = new RegExp(`^${SUB_PROVISION_TOKEN}$`);
/**
 * Group 1 distinguishes a § from an Artikel. Groups 2/3 stop before any Arabic letter suffix;
 * group 4 carries a canonical uppercase Roman Artikel numeral (+ optional lowercase suffix).
 */
const PROVISION_HEAD = String.raw`(?:(§)§*\s*(\d+)|${ARTIKEL}\s*(?:(\d+)|(${ROMAN_ARTIKEL_NUMBER})))`;
const INITIAL_PROVISION = new RegExp(`^${PROVISION_HEAD}`);
const AFTER_LAW = new RegExp(String.raw`(?<=\s)${PROVISION_HEAD}`, 'g');
const LAW_START = new RegExp(`^${ABBREVIATION_START}`);
/** Keep the opening letter of an adjacent token ("Abs1abs2") out of the preceding suffix. */
const SUB_AT = new RegExp(
  String.raw`\s*${SUB_PROVISION_TOKEN}(?=\s|[.,]|$|${SUB_PROVISION_TOKEN})`,
  'y',
);
/** The EU recital marker (Erwägungsgrund, abbreviated ErwGr) as a regex source, matched with `i`. */
const RECITAL_MARKER = String.raw`(?:erwgr|erwägungsgrund|erwaegungsgrund)\.?\s*(\d+)`;
/** Case-sensitive recital marker so NORM_EXPLICIT keeps Roman numerals strictly uppercase. */
const RECITAL_MARKER_CS = String.raw`(?:[Ee][Rr][Ww][Gg][Rr]|[Ee][Rr][Ww][Ää][Gg][Uu][Nn][Gg][Ss][Gg][Rr][Uu][Nn][Dd]|[Ee][Rr][Ww][Aa][Ee][Gg][Uu][Nn][Gg][Ss][Gg][Rr][Uu][Nn][Dd])\.?\s*\d+`;
/**
 * An explicit norm citation — a section sign, a Paragraph or Artikel keyword (Arabic, "eins", or
 * canonical uppercase Roman after Artikel), or an EU recital marker followed by a number.
 */
const NORM_EXPLICIT = new RegExp(`§|${SPELLED_PROVISION}|\\b${RECITAL_MARKER_CS}`);
/** A recital cited with no act ("Erwägungsgrund 47"). Group 1 is the recital number. */
const RECITAL_ONLY = new RegExp(`^${RECITAL_MARKER}$`, 'i');
/** A section-first recital cite ("ErwGr 47 DSGVO"): group 1 the number, group 2 the act. */
const RECITAL_FIRST = new RegExp(String.raw`^${RECITAL_MARKER}\s+(\S.*)$`, 'i');
/** An abbreviation-first recital cite ("DSGVO ErwGr47"): group 1 the act, group 2 the number. */
const RECITAL_AFTER = new RegExp(
  String.raw`^(${ABBREVIATION_START}(?:.*?\S)?)\s+${RECITAL_MARKER}(?:\s+\S.*)?$`,
  'i',
);
/**
 * Candidate list boundaries. VfGH also uses a period between numbered §§ of the same law
 * ("ParteienG 2012 §1, §2. §4, §10, §11"). Leave dotted words and ordinals to the chain parser.
 */
const PROVISION_BOUNDARY = /,|(?<=\d)\.(?=\s+§+\s*\d)/g;
/**
 * A ". " that may open another full norm — OGH (Justiz) headnotes join several, each naming its
 * own law ("ZPO §179. ZPO §275 Abs2"). Only before the start of an abbreviation, and never after
 * a sub-provision, Artikel keyword ("Abs. 1", "lit. a", "Art. 7"), or dotted provision joiner
 * ("bzw.", "u.", "iVm.", "i.V.m.", "i. V. m."), whose value or next norm follows it. An ordinal
 * or numbered sub-provision noun ("2. Satz", "5. Fall", "2. Halbsatz", "1. HS", "erster Satz")
 * ends a norm ("SMG §28a Abs1 5. Fall. SMG §28b") and never opens one: the noun is still part
 * of the norm before it, while law names only starting with one ("Satzung", "HS-QSG", "TSG",
 * "Fallschirmverordnung") still split. `parseChain` drops the separators that fall inside a
 * sub-provision or between two ("Abs1. UAbs. 1", "Abs1. 2. und 5. Fall"), which only a
 * left-to-right reading can tell. A number after "idF" (or "idF der" / "idF des") is the ordinal
 * of the amending act it names ("MRG §16 Abs1 idF 3. WÄG Art 2"), never the end of a norm;
 * before the section, the clause is the version cited, which `lawOf` drops from the law ("MRG
 * idF 3. WÄG §16" is MRG § 16). The idF and "i. V. m." checks sit after the "." so they run only
 * at a ".". A date after a ". " still splits off ("ZPO §1. 12. Mai §2"), so the norm before it
 * resolves and the date part is named as written.
 */
const NORM_SEPARATOR = new RegExp(
  String.raw`(?<!\b(?:[Aa][Bb][Ss](?:[Cc][Hh][Nn])?|[Zz]|[Ll][Ii][Tt]|[Aa][Rr][Tt](?:[Ii][Kk][Ee][Ll])?|[Bb][Zz][Ww]|[Ii][Vv][Mm]))\.(?<!\bidF\s+(?:de[rs]\s+)?\d+\.)(?<!\b[Ii]\.\s*[Vv]\.\s*[Mm]\.)(?<!(?<![Ll][Ii][Tt]\.?\s+)\b[Uu]\.)(?!(?<=\b[Ii]\.)\s+[Vv]\.\s*[Mm]\.?(?![A-Za-zÄÖÜäöüß]))(?!(?<=\b[Ii]\.\s*[Vv]\.)\s+[Mm]\.?(?![A-Za-zÄÖÜäöüß]))\s+(?=${ORDINAL_LED_WORD}|§+\s*\d)(?!(?:${WORD_JOINER}\s+)?(?:\d+\.\s*|${ORDINAL_WORD}\s+)?${SUB_PROVISION_NOUN})`,
  'g',
);
/** A §/Artikel number after a law's name — what makes a part of a ". "-joined entry a norm. */
const PROVISION_AFTER_LAW = new RegExp(
  String.raw`\s(?:§+\s*\d|${ARTIKEL}\s*(?:\d|${ROMAN_ARTIKEL_NUMBER}))`,
);
/**
 * A leading CELEX number — VwGH prefixes an EU norm with it ("32016R0679 DSGVO Art6 Abs1"):
 * sector digit, year, act-type letters, then the number or the "/TXT" a treaty text carries.
 */
const LEADING_CELEX = /^([1-9]\d{4}[A-Z]{1,2}(?:\d+[A-Z]?|\/TXT))\s+(\S.*)$/;
/**
 * A sector-1 TFEU (E) or TEU (M) CELEX, of one article ("12010E267") or the whole treaty
 * ("12012E/TXT") — RIS consolidates both treaties. Only from 2008, the first post-Lisbon
 * consolidation: an earlier E or M CELEX ("11997E175") names the EC Treaty or a pre-Lisbon TEU,
 * whose articles RIS does not hold.
 */
const TREATY_CELEX = /^120(?:0[89]|[1-9]\d)[EM](?:\d|\/TXT$)/;
/** The CELEX sector of EU case law ("62014CJ0362") — a court decision, never an act. */
const CASE_LAW_SECTOR = '6';
/**
 * The EU court a case-law CELEX names, by the first letter of its document type ("CJ", "TJ") —
 * `norms_cited` carries judgments of both courts this way.
 */
const EU_COURT_BY_LETTER = new Map([
  ['C', 'the Court of Justice of the European Union'],
  ['T', 'the General Court of the European Union'],
]);

/** An EU act RIS does not consolidate. */
interface EuAct {
  /** The act as named in guidance; absent for one cited by its number, which the label shows. */
  readonly act?: string;
  /** Absent when the abbreviation names more than one act, or only its number. */
  readonly celex?: string;
}

const CHARTER: EuAct = {
  act: 'the Charter of Fundamental Rights of the European Union',
  celex: '12016P/TXT',
};
/** Renumbered at Amsterdam and consolidated several times, so no one CELEX names it. */
const EC_TREATY: EuAct = { act: 'the Treaty establishing the European Community (EC Treaty)' };

/**
 * EU acts cited by an abbreviation RIS consolidated law does not hold, keyed by the abbreviation
 * as compared (`comparableLawName`) — matched exactly,
 * so an Austrian abbreviation that only starts with "EU" ("EU-JZG") is never caught. Derived
 * 2026-10-24 from `norms_cited` across dsk, bvwg, vwgh, vfgh, and justiz (OGH headnotes): each
 * abbreviation returned found: false when looked up live with an Artikel, and each CELEX resolves
 * on EUR-Lex. AEUV, EUV, and EMRK are absent on purpose — RIS consolidates all three. EG, EGV,
 * and EG-Vertrag (the EC Treaty) hold no RIS law of that abbreviation: a title search for "EG"
 * matched EC agreements with third countries instead, and one for "EG-Vertrag" matched nothing
 * (2026-10-24).
 */
const EU_ACTS: ReadonlyMap<string, EuAct> = new Map([
  ['dsgvo', { act: 'Regulation (EU) 2016/679', celex: '32016R0679' }],
  ['eg', EC_TREATY],
  ['egv', EC_TREATY],
  ['eg-vertrag', EC_TREATY],
  ['grc', CHARTER],
  ['eu-grc', CHARTER],
  ['eu-grundrechte-charta', CHARTER],
  ['eugvvo 2012', { act: 'Regulation (EU) No 1215/2012', celex: '32012R1215' }],
  [
    'eugvvo',
    {
      act: 'Regulation (EC) No 44/2001 or Regulation (EU) No 1215/2012, which courts both cite as EuGVVO',
    },
  ],
  ['euinsvo 2015', { act: 'Regulation (EU) 2015/848', celex: '32015R0848' }],
  ['euuvo', { act: 'Regulation (EC) No 4/2009', celex: '32009R0004' }],
]);

/** The EU legal orders an act number names ("2002/16/EG", "(EU) 2016/679"), as compared. */
const EU_ORDER = '(?:eg|eu|ewg|egks|euratom)';
/**
 * An EU act cited by its number, matched against the abbreviation as `comparableLawName`
 * writes it: optionally one designator — VO, RL, E, Entscheidung, Beschluss, or one word ending
 * in "richtlinie" or "verordnung" ("Geldwäscherichtlinie"), optionally after an ordinal ("6. ")
 * and before "Kommission" or "Rat" — then the number, new-style ("2002/16/EG") or with the order
 * first ("(EG) 178/2002", "(EU) Nr. 1215/2012"). The whole abbreviation must be the act, so
 * Austrian law naming one among other words ("Sammelgesetz - Anpassung Richtlinie (EU)
 * 2024/1233", "Richtlinie 2016/801/EU, erforderliche Anpassung") is none, and neither is a
 * compound ending in "-RL" or "-VO" ("UmsetzungsG-RL 2014/54/EU"), which no designator matches.
 * Anchored at both ends, with no quantifier nested in another and no two adjacent ones over the
 * same characters, so it reads an abbreviation in one linear pass.
 */
const EU_ACT_NUMBER = new RegExp(
  String.raw`^(?:(?:\d+\. ?)?(?:vo|rl|e|entscheidung|beschluss|[a-zäöüß]*(?:richtlinie|verordnung))(?: (?:kommission|rat))? ?)?(?:\d+\/\d+\/${EU_ORDER}|\(${EU_ORDER}\) ?(?:nr\.? ?)?\d+\/\d+)$`,
);
/**
 * An act cited by its number is named by that number alone: no CELEX is derived from it, since
 * the cite does not always give the act type and older numbers carry a two-digit year.
 */
const NUMBERED_EU_ACT: EuAct = {};

/** The EU act an abbreviation names, if it is one RIS does not consolidate. */
function euActOf(abbreviation: string): EuAct | undefined {
  const compared = comparableLawName(abbreviation);
  return EU_ACTS.get(compared) ?? (EU_ACT_NUMBER.test(compared) ? NUMBERED_EU_ACT : undefined);
}

/**
 * Federal abbreviations and common names for laws RIS files without an `Abkuerzung`, mapped
 * (keyed by {@link comparableLawName}) to the exact federal `Kurztitel` RIS indexes them under.
 * Applied only on federal lookups (`stateHint === undefined`) where zero laws collide.
 */
const FEDERAL_LAW_ALIASES: ReadonlyMap<string, string> = new Map([
  ['gfk', 'Konvention über die Rechtsstellung der Flüchtlinge'],
  ['flkonv', 'Konvention über die Rechtsstellung der Flüchtlinge'],
  ['genfer flüchtlingskonvention', 'Konvention über die Rechtsstellung der Flüchtlinge'],
]);

const CANONICAL_FEDERAL_ALIAS_TITLES: ReadonlyMap<string, string> = new Map(
  [...new Set(FEDERAL_LAW_ALIASES.values())].map((title) => [comparableLawName(title), title]),
);

function aliasTargetOf(part: string): string | undefined {
  const key = comparableLawName(part);
  return FEDERAL_LAW_ALIASES.get(key) ?? CANONICAL_FEDERAL_ALIAS_TITLES.get(key);
}

/**
 * Resolve a federal law alias directly ("GFK", "FlKonv", "Genfer Flüchtlingskonvention") or as a
 * trailing parenthesized pair `outer (inner)` where both `outer` and `inner` map to the same
 * canonical target (each matching either a {@link FEDERAL_LAW_ALIASES} key for that target or
 * the target's own canonical title). Unknown qualifiers such as `(Protokoll)` never match.
 * Runs in linear time.
 */
function resolveFederalAlias(raw: string): string | undefined {
  const direct = FEDERAL_LAW_ALIASES.get(comparableLawName(raw));
  if (direct !== undefined) return direct;
  const trimmed = dropClosingMarks(raw.trim());
  if (!trimmed.endsWith(')')) return undefined;
  const open = trimmed.lastIndexOf('(');
  if (open <= 0) return undefined;
  const outer = trimmed.slice(0, open).trim();
  const inner = trimmed.slice(open + 1, -1).trim();
  if (!outer || !inner || inner.includes(')')) return undefined;
  const outerTarget = aliasTargetOf(outer);
  if (outerTarget === undefined) return undefined;
  return aliasTargetOf(inner) === outerTarget ? outerTarget : undefined;
}

/** A joiner directly before an opening parenthesis (" und (", ", (") — separates two groups. */
const JOINER_BEFORE_OPEN = new RegExp(String.raw`(?:[,–&-]|${WORD_JOINER})\s*\(`, 'y');

function isClosingMarkChar(ch: string): boolean {
  return (
    isWhitespaceChar(ch) ||
    ch === '.' ||
    ch === ',' ||
    ch === ';' ||
    ch === ':' ||
    ch === '!' ||
    ch === '?' ||
    ch === '…'
  );
}

/**
 * Strip whole-citation outer parentheses (nested included, composed with closing marks) and any
 * unmatched edge `(` or `)` in linear time while preserving balanced inner parentheses
 * ("Art. 6 (1) B-VG", "(EU) 2016/679", "6 Ob 56/21k (22.1.2022)", "(§ 6 DSG) und (§ 7 DSG)").
 * Trailing `)` on interior sub-provisions ("(Art. 6 Abs. 1 lit. a) DSGVO)") do not close an
 * enclosing outer parenthesis. Leaves texts of only parens/marks unchanged via `dropClosingMarks`.
 */
function stripOuterParens(text: string): string {
  const trimmed = text.trim();
  if (trimmed === '') return '';
  if (!trimmed.includes('(') && !trimmed.includes(')')) return dropClosingMarks(trimmed);

  let ignoredClose: Set<number> | undefined;
  if (trimmed.startsWith('(')) {
    let lastContent = trimmed.length - 1;
    while (lastContent >= 0 && isClosingMarkChar(trimmed.charAt(lastContent))) lastContent--;
    for (const { end } of subProvisionSpans(trimmed)) {
      const pos = end - 1;
      if (pos < 0 || trimmed.charAt(pos) !== ')' || pos >= lastContent) continue;
      let next = end;
      while (next < trimmed.length && isWhitespaceChar(trimmed.charAt(next))) next++;
      if (next > lastContent) continue;
      const nextCh = trimmed.charAt(next);
      if (nextCh === ')' || nextCh === '(') continue;
      JOINER_BEFORE_OPEN.lastIndex = next;
      if (JOINER_BEFORE_OPEN.test(trimmed)) continue;
      ignoredClose ??= new Set();
      ignoredClose.add(pos);
    }
  }

  const pair = new Int32Array(trimmed.length).fill(-1);
  const openStack: number[] = [];
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed.charAt(i);
    if (ch === '(') {
      openStack.push(i);
    } else if (ch === ')' && !ignoredClose?.has(i)) {
      const open = openStack.pop();
      if (open !== undefined) {
        pair[open] = i;
        pair[i] = open;
      }
    }
  }

  let lo = 0;
  let hi = trimmed.length;
  for (;;) {
    while (lo < hi && isWhitespaceChar(trimmed.charAt(lo))) lo++;
    let end = hi;
    while (end > lo && isClosingMarkChar(trimmed.charAt(end - 1))) end--;
    if (end > lo) hi = end;
    if (lo >= hi) break;

    const first = trimmed.charAt(lo);
    const last = trimmed.charAt(hi - 1);
    if (first === '(' && last === ')' && pair[lo] === hi - 1) {
      lo++;
      hi--;
      continue;
    }
    if ((first === '(' || first === ')') && pair[lo] === -1) {
      lo++;
      continue;
    }
    if ((last === ')' || last === '(') && pair[hi - 1] === -1) {
      hi--;
      continue;
    }
    break;
  }
  return lo < hi ? trimmed.slice(lo, hi) : dropClosingMarks(trimmed);
}

/** A citation split from the CELEX number it leads with, when it leads with one. */
function splitLeadingCelex(citation: string): { celex: string; rest: string } | null {
  const match = LEADING_CELEX.exec(citation);
  if (match?.[1] === undefined || match[2] === undefined) return null;
  return { celex: match[1], rest: match[2] };
}

/**
 * A citation without its trailing "allg" (allgemein — a reference to the act as a whole), when it
 * follows a bare abbreviation: Justiz (OGH) headnotes cite "DSGVO allg", "KO allg", "AHVB 1986
 * allg". Lowercase only: a law's own "Allg" is capitalized ("Allg GAG", "GdO Allg Krnt 1998") and
 * no abbreviation ends in it. A cite with a section ("StGB §28 allg") is left to its own parse.
 */
function dropGeneralReference(citation: string): string {
  if (!citation.endsWith('allg') || !/\s/.test(citation.charAt(citation.length - 5))) {
    return citation;
  }
  const head = citation.slice(0, -4).trimEnd();
  return BARE_ABBREVIATION.test(head) && !head.includes('/') && !NORM_EXPLICIT.test(head)
    ? head
    : citation;
}

/** Parsed norm citation. */
interface NormParse {
  readonly abbreviation: string;
  /** The Artikel a § is cited in ("2" from "Art. 2 § 6 DSG"), which RIS's label carries too. */
  readonly article?: string;
  /**
   * The law's promulgation gazette stripped from a provision+law+gazette cite
   * ("BGBl. I Nr. 33/2013" from "§ 28 Abs. 1 VwGVG, BGBl. I Nr. 33/2013"). It identifies
   * the act when only its kind is given, otherwise it's offered on a miss. An amending
   * version clause ("idF …") never supplies it.
   */
  readonly gazetteRef?: string;
  /** The part of a provision list not searched, kept verbatim for ranges and sub-provisions. */
  readonly omitted?: string;
  /**
   * The other provisions of a comma-joined entry, each as its own cite ("DSG §24" from
   * "DSG §1, §24"), and the other norms of a ". "-joined one as written ("ZPO §275 Abs2" from
   * "ZPO §179. ZPO §275 Abs2"). Absent for a single provision.
   */
  readonly others?: readonly string[];
  /** The recital number of an EU recital cite ("47" from "DSGVO ErwGr47"); no section then. */
  readonly recital?: string;
  readonly section?: string;
  readonly sectionType?: 'Artikel' | 'Paragraph';
  /** Single § with a spaced f can mean either a suffix or "and following". */
  readonly spacedF?: true;
  /**
   * Set when the text of the provision parsed names the version its law is read in ("ABGB aF
   * §140", "ABGB §167 idF BGBl I 2013/15"): the lookup searches the version in force on the
   * requested date instead, and says so. In a comma-joined entry, a version on any provision of the
   * first law sets it, since the clause there often covers every provision listed ("ASVG §609
   * Abs19, §615 Abs1 Z4, jeweils idF …"); a later norm under another law, or of a ". "-joined
   * entry, carries its own version into the cite `others` names, so it never does.
   */
  readonly versionCited?: true;
}

/** The marker RIS cites a section with — "Art" for an Artikel, "§" otherwise. */
function sectionMarker(sectionType: LegislationSearchParams['sectionType']): string {
  return sectionType === 'Artikel' ? 'Art' : '§';
}

/** Normalize an Artikel number: drop spaces and convert canonical uppercase Roman to Arabic. */
function normalizeArticleNumber(raw: string): string {
  const compact = raw.replace(/\s+/g, '');
  return romanToArabic(compact) ?? compact;
}

/**
 * Read the number only if the remaining text fits the position of the provision. After a
 * law, whitespace opens a free tail (an index letter, for example). A provision on its own
 * or at the end of a title must account for every token. Try the suffix first ("§1330A"),
 * then let the letter open a sub-provision instead ("§4Abs1"). Canonical uppercase Roman
 * Artikel numerals already include any lowercase suffix and convert to Arabic directly.
 */
function provisionNumber(
  s: string,
  head: RegExpExecArray,
  position: 'alone' | 'after-law' | 'before-dash',
): string | undefined {
  const start = head.index + head[0].length;
  const complete = (from: number) => {
    let cursor = from;
    while (cursor < s.length) {
      if (position === 'after-law' && /\s/.test(s.charAt(cursor))) return true;
      if (position === 'after-law' && s.charAt(cursor) === ',' && isAfterLawCommaTail(s, cursor)) {
        return true;
      }
      if (cursor === s.length - 1 && /[.,]/.test(s.charAt(cursor))) return true;
      SUB_AT.lastIndex = cursor;
      if (!SUB_AT.test(s)) return false;
      cursor = SUB_AT.lastIndex;
    }
    return true;
  };
  if (head[4] !== undefined) {
    return complete(start) ? romanToArabic(head[4]) : undefined;
  }
  const digits = head[2] ?? head[3];
  if (digits === undefined) return undefined;
  const suffix = position === 'alone' ? STANDALONE_SUFFIX : SECTION_SUFFIX;
  suffix.lastIndex = start;
  if (suffix.test(s) && complete(suffix.lastIndex)) {
    return digits + s.slice(start, suffix.lastIndex).trim();
  }
  return complete(start) ? digits : undefined;
}

/**
 * Abbreviated version clauses ("idF", "i.d.F.", "i. d. F.") — always a version clause naming an
 * amending act, even on a provision-free citation ("ABGB idF KindNamRÄG 2013").
 */
const SHORT_VERSION_MARKER = String.raw`(?:idF|i\.\s*d\.\s*F\.?)(?![A-Za-zÄÖÜäöüß])`;
/**
 * Amendment-change clauses ("geändert durch", "geändert mit", "novelliert durch", "novelliert
 * mit"). Matched inside {@link SPELLED_VERSION_MARKER} so provision-free law titles carrying
 * "geändert durch" without a gazette stay intact.
 */
const CHANGE_VERSION_MARKER = String.raw`(?:[Gg]e(?:ä|ae)ndert|[Nn]ovelliert)\s+(?:durch|mit)`;
/**
 * Spelled-out version clauses ("in der Fassung", "in der Stammfassung", "geändert durch|mit",
 * "novelliert durch|mit"). On a provision-free citation with no gazette ("Abänderung des
 * Bundes-Verfassungsgesetzes in der Fassung von 1929 hinsichtlich des Schulwesens",
 * "Änderungsurkunden ... geändert durch die Konferenz") this stays part of the law's title.
 */
const SPELLED_VERSION_MARKER = String.raw`(?:[Ii]n\s+der\s+(?:[Ss]tamm)?[Ff]assung|${CHANGE_VERSION_MARKER})(?![A-Za-zÄÖÜäöüß])`;
/**
 * Current-version markers ("idgF", "idgF.", "i.d.g.F.", "i. d. g. F.", "idjgF", "i.d.j.g.F.",
 * "in der [jeweils |derzeit ]geltenden Fassung"). Bare, they drop without setting `versionCited`;
 * followed by a specific amending gazette ("§ 13 AVG idgF BGBl. I Nr. 86/2026"), they name that
 * version and set `versionCited`.
 */
const CURRENT_VERSION_MARKER = String.raw`(?:idj?gF\.?|i\.\s*d\.\s*(?:j\.\s*)?g\.\s*F\.?|[Ii]n\s+der\s+(?:(?:jeweils|derzeit)\s+)?geltenden\s+[Ff]assung)(?![A-Za-zÄÖÜäöüß])`;

const VERSION_CLAUSE = new RegExp(
  String.raw`(?<=[\s,(])(?:(?<short>${SHORT_VERSION_MARKER})|(?<spelled>${SPELLED_VERSION_MARKER}))`,
);
const SHORT_VERSION_CLAUSE = new RegExp(String.raw`(?<=[\s,(])${SHORT_VERSION_MARKER}`);
const CURRENT_VERSION_CLAUSE = new RegExp(String.raw`(?<=[\s,(])${CURRENT_VERSION_MARKER}`);
/** Trailing "zuletzt" immediately before a version clause ("§ 9 BFA-VG zuletzt in der Fassung …"). */
const TRAILING_ZULETZT = /(?<=[\s,(])zuletzt$/i;
/** Single "aF" / "nF" / "a.F." / "n.F." / "a. F." / "n. F." marker (constant width for linear time). */
const OLD_OR_NEW_TOKEN = String.raw`[an](?:F(?![A-Za-zÄÖÜäöüß]|\.[A-Za-zÄÖÜäöüß])|\.\s?F(?:\.(?![A-Za-zÄÖÜäöüß])|(?![A-Za-zÄÖÜäöüß.])))`;
/** Trailing "aF" / "nF" (alte / neue Fassung), plain, comma-led, dotted, or parenthesized (constant width). */
const OLD_OR_NEW_VERSION = /(?:[\s,][an](?:F|\.\s?F\.?)|\([an](?:F|\.\s?F\.?)\))$/;
/** Standalone "aF" / "nF" (including dotted "a.F." / "a. F.") anywhere in a cite's text. */
const OLD_OR_NEW_ANYWHERE = new RegExp(
  String.raw`(?:[\s,]${OLD_OR_NEW_TOKEN}|\([an](?:F|\.\s?F\.?)\))`,
);
/** Sticky version/current-version clause at a comma tail after an abbreviation-first provision. */
const AFTER_COMMA_VERSION_AT = new RegExp(
  String.raw`(?:[Zz][Uu][Ll][Ee][Tt][Zz][Tt](?:,\s*|\s+))?(?:${SHORT_VERSION_MARKER}|${SPELLED_VERSION_MARKER}|${CURRENT_VERSION_MARKER}|${OLD_OR_NEW_TOKEN})`,
  'y',
);
/** Sticky gazette prefix for comma tails and `. `-chain `idgF.` continuation checks. */
const GAZETTE_PREFIX_AT = new RegExp(
  String.raw`(?:(?:BGB[lI]|RGBl|StGBl|LGBl)\b|GBl[ÖO](?![A-Za-zÄÖÜäöüß])|${STATE_ORGAN.source})`,
  'iy',
);
/** First number/year pair in a gazette reference (linear via digit-run lookbehind). */
const FIRST_NUMBER_PAIR = /(?<!\d)(\d+)\s*\/\s*(\d+)/;

/**
 * True when `,` at `commaIndex` in an abbreviation-first norm opens a trailing version clause,
 * current-version marker, or promulgation gazette (", BGBl. I Nr. 33/2013", ", idgF",
 * ", zuletzt in der Fassung …", ", (BGBl. …)"). Rejects commas before other laws or words
 * (", Artenschutz", ", VStG", ", §24") in linear time.
 */
function isAfterLawCommaTail(s: string, commaIndex: number): boolean {
  let pos = commaIndex + 1;
  while (pos < s.length && isWhitespaceChar(s.charAt(pos))) pos++;
  if (s.charAt(pos) === '(') {
    pos++;
    while (pos < s.length && isWhitespaceChar(s.charAt(pos))) pos++;
  }
  AFTER_COMMA_VERSION_AT.lastIndex = pos;
  if (AFTER_COMMA_VERSION_AT.test(s)) return true;
  GAZETTE_PREFIX_AT.lastIndex = pos;
  return GAZETTE_PREFIX_AT.test(s);
}

/**
 * Drop closing marks and any trailing unmatched `(` left after slicing a law name before a
 * parenthesized gazette or version clause ("DSG (" → "DSG", "VwGVG, (" → "VwGVG", " (" → ""),
 * in a single right-to-left scan while preserving balanced inner parentheses ("Wiener
 * Mindestsicherungsgesetz (WMG)", "Verordnung (EU) 2016/679").
 */
function dropLawTailMarks(text: string): string {
  let end = text.length;
  while (end > 0) {
    const ch = text.charAt(end - 1);
    if (ch === '(' || isClosingMarkChar(ch)) end--;
    else break;
  }
  return text.slice(0, end);
}

function earliestMatch(
  a: RegExpExecArray | null,
  b: RegExpExecArray | null,
): RegExpExecArray | null {
  if (a === null) return b;
  if (b === null) return a;
  return a.index <= b.index ? a : b;
}

function matchBaseVersionClause(text: string, allowBareSpelled: boolean): RegExpExecArray | null {
  const match = VERSION_CLAUSE.exec(text);
  if (
    match !== null &&
    !allowBareSpelled &&
    match.groups?.spelled !== undefined &&
    !GAZETTE_PREFIX.test(text.slice(match.index + match[0].length))
  ) {
    return SHORT_VERSION_CLAUSE.exec(text);
  }
  return match;
}

/**
 * The earliest version clause in `text` that names a specific/historical version (`versionCited`),
 * or `null` when none qualifies. When `allowBareSpelled` is `false` (provision-free citations),
 * spelled-out "in der [Stamm]Fassung" qualifies only when a gazette follows it so genuine law
 * titles containing "in der Fassung" stay intact. A current-version marker ("idgF", "in der
 * geltenden Fassung") qualifies only when followed by a specific amending gazette.
 */
function findSpecificVersionClause(
  text: string,
  allowBareSpelled: boolean,
): RegExpExecArray | null {
  const specific = matchBaseVersionClause(text, allowBareSpelled);
  const current = CURRENT_VERSION_CLAUSE.exec(text);
  const currentWithGazette =
    current !== null && GAZETTE_PREFIX.test(text.slice(current.index + current[0].length))
      ? current
      : null;
  return earliestMatch(specific, currentWithGazette);
}

/**
 * Earliest version or current-version marker in `text` that should be dropped from a law name.
 */
function findDropClause(text: string, allowBareSpelled: boolean): RegExpExecArray | null {
  return earliestMatch(
    matchBaseVersionClause(text, allowBareSpelled),
    CURRENT_VERSION_CLAUSE.exec(text),
  );
}

/** `parse`, marked `versionCited` when `text`, the text it was read from, names a specific version. */
function withCitedVersion(
  parse: NormParse | null,
  text: string,
  allowBareSpelled = true,
): NormParse | null {
  if (parse === null) return null;
  return OLD_OR_NEW_ANYWHERE.test(text) ||
    findSpecificVersionClause(text, allowBareSpelled) !== null
    ? { ...parse, versionCited: true }
    : parse;
}

/**
 * A law's name without the version it is cited in: everything before a version or current-version
 * clause ("idF", "i.d.F.", "in der [Stamm]Fassung", "idgF", "in der geltenden Fassung", with any
 * leading "zuletzt"), then without a trailing "aF" / "nF". RIS files a law under its name alone,
 * so a title carrying the version matches nothing; the version searched stays the one in force on
 * the requested date. Nor is the mark that sets the law off from its provision or version part of
 * the name ("AVG 1991, §42", as RIS's own `Normen` write it): it would hide the year from every
 * reading of the name that looks for one.
 */
function lawOf(name: string, allowBareSpelled = true): string {
  const clause = findDropClause(name, allowBareSpelled);
  let law =
    clause === null ? dropClosingMarks(name) : dropLawTailMarks(name.slice(0, clause.index));
  if (clause !== null && TRAILING_ZULETZT.test(law)) {
    law = dropLawTailMarks(law.replace(TRAILING_ZULETZT, ''));
  }
  return dropClosingMarks(law.replace(OLD_OR_NEW_VERSION, ''));
}

/**
 * Extract the first resolvable gazette reference from text starting at a gazette prefix
 * ("BGBl. I Nr. 33/2013 idF BGBl. I Nr. 57/2018" → "BGBl. I Nr. 33/2013"). Slices before any
 * trailing version clause so an amending gazette is never attributed as a missing base gazette.
 */
function extractGazetteRef(textFromGazette: string): string | undefined {
  const version = findDropClause(textFromGazette, true);
  const headText = version === null ? textFromGazette : textFromGazette.slice(0, version.index);
  const rewritten = rewriteYearBeforeNr(headText);
  const pair = FIRST_NUMBER_PAIR.exec(rewritten);
  if (pair?.[1] === undefined || pair[2] === undefined) return undefined;
  const candidate = rewritten.slice(0, pair.index + pair[0].length).trim();
  return readGazetteNumber(candidate) !== null ? candidate : undefined;
}

/**
 * Read a promulgation gazette from a provision's trailing text when one appears before any
 * version clause ("§ 28 Abs. 1, BGBl. I Nr. 33/2013" → "BGBl. I Nr. 33/2013"; an amending
 * gazette inside "idF BGBl. …" returns `undefined`).
 */
function gazetteRefFromTail(tail: string): string | undefined {
  const gazette = GAZETTE_PREFIX.exec(tail);
  if (gazette === null) return undefined;
  const version = findDropClause(tail, true);
  if (version !== null && version.index < gazette.index) return undefined;
  return extractGazetteRef(tail.slice(gazette.index));
}

/**
 * Strip a trailing promulgation gazette or version clause from the law text following a
 * section-first provision. Pads with a leading space so a provision followed directly by a
 * version clause with no law ("§ 1 in der Fassung BGBl. …") yields an empty law instead of
 * treating the clause words as the law's name.
 */
function stripLawTail(rest: string): { readonly gazetteRef?: string; readonly law: string } {
  const padded = ` ${rest}`;
  const clause = findDropClause(padded, true);
  const gazette = GAZETTE_PREFIX.exec(padded);
  if (gazette !== null && (clause === null || gazette.index < clause.index)) {
    const before = dropLawTailMarks(padded.slice(0, gazette.index)).trimStart();
    const law = dropClosingMarks(before.replace(OLD_OR_NEW_VERSION, ''));
    const gazetteRef = extractGazetteRef(padded.slice(gazette.index));
    return { law, ...(gazetteRef !== undefined && { gazetteRef }) };
  }
  return { law: lawOf(padded, true).trimStart() };
}

/** An Artikel numbered in canonical Roman numerals ("ArtII", "Art. IX") — how an amending act is divided. */
const ROMAN_ARTIKEL = new RegExp(
  String.raw`(?<![A-Za-zÄÖÜäöüß])${ARTIKEL}\s*${ROMAN_ARTIKEL_NUMBER}`,
);

/**
 * True when a version clause names the amending act by gazette number and then cites one of its
 * Roman-numbered Artikel, with no §/Artikel number of the law before the version clause and no §
 * inside the clause ("AngG idF des BG 3.7.1975 BGBl 1975/418 ArtII Abs1"): the provision cited is
 * the amending act's, so the cite keeps its gazette reading and its version clause is not dropped.
 */
function citesAmendingActArtikel(s: string): boolean {
  const version = findSpecificVersionClause(s, true);
  if (version === null) return false;
  if (NORM_EXPLICIT.test(s.slice(0, version.index))) return false;
  const clause = s.slice(version.index);
  if (clause.includes('§')) return false;
  const prefix = GAZETTE_PREFIX.exec(clause);
  if (prefix === null) return false;
  const named = rewriteYearBeforeNr(clause.slice(prefix.index));
  return readGazetteNumber(named) !== null && ROMAN_ARTIKEL.test(named);
}

/**
 * Generic Austrian act-kind head nouns (nominative and genitive singular, full and short forms)
 * that name only the kind of act rather than a specific law title when followed by a gazette
 * reference ("§ 5 des Bundesgesetzes BGBl. Nr. 51/1991", "i.d.g.F. des Bundesgesetzes BGBl. …").
 * Excludes real laws (`LVG`, `VG`, hyphenated `Bundes-Verfassungsgesetz`, `B-VG`, `S. BG`).
 */
const GENERIC_ACT_KIND_WORD_AT =
  /(?:(?:(?:Bundes|Landes)?(?:verfassungs)?gesetz(?:es)?|Verordnung|Kundmachung|Novelle|Staatsvertrag(?:es|s)?|(?:Ü|Ue)bereinkommen(?:s)?|Abkommen(?:s)?|Beschl(?:uss|uß)(?:es)?)(?![A-Za-zÄÖÜäöüß0-9-])|(?:BVG|BG|LG|VO|Kdm|G|V)(?:\.(?![A-Za-zÄÖÜäöüß0-9-])|(?![A-Za-zÄÖÜäöüß0-9.-])))/iy;
const ACT_DATE_VOM_AT = /(?:vom(?=\s)|v\.)/iy;
const ACT_DATE_DAY_AT = /\d{1,2}\./y;
const ACT_DATE_MONTH_NUM_AT = /\d{1,2}\./y;
const ACT_DATE_MONTH_WORD_AT =
  /(?:J(?:ä|ae)nner|Januar|Jän\.?|Jan\.?|Feber|Februar|Feb\.?|M(?:ä|ae)rz|Mär\.?|April|Apr\.?|Mai|Juni?|Juli?|August|Aug\.?|September|Sept?\.?|Oktober|Okt\.?|November|Nov\.?|Dezember|Dez\.?)(?=\s)/iy;
const ACT_DATE_YEAR_AT = /(?:\d{4}|\d{2})(?![A-Za-zÄÖÜäöüß0-9])/y;

function skipSpaces(s: string, at: number): number {
  let pos = at;
  while (pos < s.length && isWhitespaceChar(s.charAt(pos))) pos++;
  return pos;
}

function skipCommasAndSpaces(s: string, at: number): number {
  let pos = at;
  while (pos < s.length && (s.charAt(pos) === ',' || isWhitespaceChar(s.charAt(pos)))) pos++;
  return pos;
}

/** Scan an optional `[vom|v.] <date>` (numeric or German month) at `start` without backtracking. */
function skipActDate(s: string, start: number): number | undefined {
  let pos = start;
  ACT_DATE_VOM_AT.lastIndex = pos;
  if (ACT_DATE_VOM_AT.test(s)) {
    pos = skipSpaces(s, ACT_DATE_VOM_AT.lastIndex);
  }
  ACT_DATE_DAY_AT.lastIndex = pos;
  if (!ACT_DATE_DAY_AT.test(s)) return undefined;
  pos = skipSpaces(s, ACT_DATE_DAY_AT.lastIndex);
  ACT_DATE_MONTH_NUM_AT.lastIndex = pos;
  if (ACT_DATE_MONTH_NUM_AT.test(s)) {
    pos = skipSpaces(s, ACT_DATE_MONTH_NUM_AT.lastIndex);
  } else {
    ACT_DATE_MONTH_WORD_AT.lastIndex = pos;
    if (!ACT_DATE_MONTH_WORD_AT.test(s)) return undefined;
    pos = skipSpaces(s, ACT_DATE_MONTH_WORD_AT.lastIndex);
  }
  ACT_DATE_YEAR_AT.lastIndex = pos;
  return ACT_DATE_YEAR_AT.test(s) ? ACT_DATE_YEAR_AT.lastIndex : undefined;
}

/**
 * Scan one generic act-kind word plus optional `[vom] <date>` starting at `start`.
 * Returns the exclusive end index, or `undefined` if no generic act-kind starts there.
 */
function skipGenericActKind(s: string, start: number): number | undefined {
  GENERIC_ACT_KIND_WORD_AT.lastIndex = start;
  if (!GENERIC_ACT_KIND_WORD_AT.test(s)) return undefined;
  let pos = GENERIC_ACT_KIND_WORD_AT.lastIndex;
  let afterSep = pos;
  if (s.charAt(afterSep) === ',') afterSep++;
  const afterSpaces = skipSpaces(s, afterSep);
  if (afterSpaces > pos) {
    const afterDate = skipActDate(s, afterSpaces);
    if (afterDate !== undefined) pos = afterDate;
  }
  return pos;
}

/**
 * True when `raw` names only a generic Austrian act kind (optionally with an enactment date)
 * rather than a specific law title ("Bundesgesetz", "Verordnung", "BG", "Gesetz",
 * "Bundesgesetz vom 12.12.1990"). Excludes real laws (`LVG`, `VG`, `B-VG`,
 * `Bundes-Verfassungsgesetz`, `S. BG`, compounds, and multi-word titles).
 */
function isGenericActKind(raw: string): boolean {
  const trimmed = dropClosingMarks(raw.trim());
  if (!trimmed) return false;
  return skipGenericActKind(trimmed, 0) === trimmed.length;
}

/** A bare abbreviation, short title, or resolvable federal alias, as the bare-law route reads one. */
function isBareLaw(s: string): boolean {
  return (
    (BARE_ABBREVIATION.test(s) && !s.includes('/')) ||
    resolveFederalAlias(s) !== undefined ||
    readLawPair(s) !== undefined
  );
}

/** The dash a long title puts before its short form: a hyphen or an en dash, between spaces. */
const SHORT_FORM_DASH = / [-–](?= )/g;
/** The short form after the dash: one whitespace-free word. */
const SHORT_FORM_WORD = /\S+/y;
/** What follows the short form's word: an optional four-digit year, then a §/Artikel number. */
const SHORT_FORM_PROVISION = new RegExp(
  String.raw`\s+(?:\d{4}\s+)?(?:§+\s*\d|${ARTIKEL}\s*(?:\d|${ROMAN_ARTIKEL_NUMBER}))`,
  'y',
);
/** A citation opening with its §/Artikel number — section-first, so its law comes after. */
const SECTION_LEAD = new RegExp(String.raw`^(?:§|${ARTIKEL}\s*(?:\d|${ROMAN_ARTIKEL_NUMBER}))`);
/** A §/Artikel number anywhere in a text. */
const PROVISION_MARKER = new RegExp(
  String.raw`§|(?<![A-Za-zÄÖÜäöüß])${ARTIKEL}\s*(?:\d|${ROMAN_ARTIKEL_NUMBER})`,
  'g',
);

/** True when the text ends in a §/Artikel number and its sub-provisions ("ASVG §5 Abs1"). */
function endsInProvision(text: string): boolean {
  let last = -1;
  for (const marker of text.matchAll(PROVISION_MARKER)) last = marker.index;
  if (last < 0) return false;
  const tail = text.slice(last);
  const head = INITIAL_PROVISION.exec(tail);
  return head !== null && provisionNumber(tail, head, 'before-dash') !== undefined;
}

/**
 * Where a long title's short form starts — "StaatsanwaltschaftsG - StAG §35 Abs1" is cited by
 * "StAG §35 Abs1", and "… nach §351g ASVG - VO-HMV §29" by "VO-HMV §29", so the § 351g the long
 * title names is part of the title. A short form is an abbreviation after a spaced dash that is
 * followed by its §/Artikel number, optionally after a four-digit year ("Jagdgesetz 2004 - TJG
 * 2004"). Not when the text before the dash is itself a whole cite — one opening with its
 * §/Artikel number, or ending in one ("ASVG §5 - ABGB §1") — since the dash then joins two cites.
 * Each dash is examined once and the word after it scanned once, so the scan is linear.
 */
function shortFormStart(s: string): number | undefined {
  for (const dash of s.matchAll(SHORT_FORM_DASH)) {
    const word = dash.index + 3;
    SHORT_FORM_WORD.lastIndex = word;
    if (!SHORT_FORM_WORD.test(s)) continue;
    SHORT_FORM_PROVISION.lastIndex = SHORT_FORM_WORD.lastIndex;
    if (!SHORT_FORM_PROVISION.test(s)) continue;
    const title = s.slice(0, dash.index);
    if (SECTION_LEAD.test(title) || endsInProvision(title)) return undefined;
    /**
     * Decide at the first qualifying provision so a chain of cites never rescans
     * successively longer prefixes. A subject ("LUFT") stays in the title.
     */
    const tail = s.slice(word, SHORT_FORM_WORD.lastIndex);
    if (tail.endsWith('.')) return word;
    const letters = tail.toLowerCase().replace(/[-–—]/g, '');
    /**
     * A short form usually draws letters in order from the title. A state omitted from
     * the title ("Jagdgesetz - TJG") or a treaty's alternate name ("… - EMRK") can
     * break that order. Distinguish their endings from names like "Kontrollverordnung".
     */
    if (/(?:gesetz(?:buch)?|ordnung|konvention)$/u.test(letters)) return undefined;
    if (/(?:g|gb|o|v|k)$/u.test(letters)) return word;
    const lower = title.toLowerCase();
    let next = 0;
    for (const letter of letters) {
      const found = lower.indexOf(letter, next);
      if (found < 0) return undefined;
      next = found + letter.length;
    }
    return letters.length > 0 ? word : undefined;
  }
  return undefined;
}

/**
 * Parse the abbreviation-first shape — the abbreviation precedes the §/Artikel marker ("DSG §1",
 * "EMRK Art8"), optionally with a trailing sub-provision that is discarded ("DSG §22 Abs1",
 * "DSGVO Art6 Abs1 litc", "DSGVO Art4 Z2", "DSG §6(1)", "IPRG §4Abs.1"). Anchored on the marker,
 * not on whitespace, so a multi-token abbreviation stays whole ("B-VG", "TKG 2021"); the leading
 * letter or ordinal (and, for the §-branch, the §-free abbreviation body) keeps a section-first
 * string out of this branch. `parseNorm` runs it BEFORE the section-first branches — whose
 * un-anchored regexes would otherwise read "§22 Abs1" as "§ <section> <abbreviation>" and
 * mis-parse the abbreviation to "Abs1" — and BEFORE the BARE_ABBREVIATION fallback, which would
 * otherwise swallow "EMRK Art8" as a literal abbreviation and resolve nothing.
 *
 * A long title cited with its short form reads from the short form (`shortFormStart`), and the
 * law is read without the version it is cited in (`lawOf`: "ABGB idF 2. ErwSchG §254" is ABGB
 * § 254), the parse marked `versionCited` when `s` names one. Both feed the comma-joined rest,
 * which `parseJoined` names under this abbreviation.
 *
 * A § takes precedence over an Artikel in a title. Only the first § can end a law name.
 */
function parseAbbreviationFirst(s: string): NormParse | null {
  const shortForm = shortFormStart(s);
  const short = shortForm === undefined ? null : readAbbreviationFirst(s.slice(shortForm));
  return withCitedVersion(short ?? readAbbreviationFirst(s), s);
}

/**
 * An abbreviation (with optional leading ordinal or trailing year) and the bare Artikel its §
 * stands in ("GGG Art1", "GGG Art. V", "1. ZPMRK Art. 1" before "§ 1"). A longer name keeps the
 * Artikel, which can be part of a title ("Aufhebung des Art. 5 §3").
 */
const LAW_AND_ARTICLE = new RegExp(
  String.raw`^((?:\d+\.\s)?[^\s,]+(?:\s\d{4})?),?\s+${ARTIKEL}\s*(\d+[a-zA-Z]?|${ROMAN_ARTIKEL_NUMBER}),?$`,
);
/** The text before a § that a word joins to the Artikel before it ("DSG Art2 iVm §6"): no law. */
const ENDS_IN_JOINER = new RegExp(`${WORD_JOINER}$`);

/** The abbreviation-first reading of a cite as it stands, its law without the version note. */
function readAbbreviationFirst(s: string): NormParse | null {
  const law = LAW_START.exec(s);
  if (!law) return null;
  const firstSign = s.indexOf('§');
  let article: NormParse | null = null;
  for (const head of s.matchAll(AFTER_LAW)) {
    if (head.index < law[0].length) continue;
    const paragraph = head[1] !== undefined;
    if (paragraph ? head.index !== firstSign : article !== null) continue;
    const section = provisionNumber(s, head, 'after-law');
    if (section === undefined) continue;
    const abbreviation = lawOf(s.slice(0, head.index).trimEnd());
    const gazetteRef = gazetteRefFromTail(s.slice(head.index));
    if (paragraph) {
      if (article !== null && ENDS_IN_JOINER.test(abbreviation)) break;
      const [, lawAlone = abbreviation, inArticle] = LAW_AND_ARTICLE.exec(abbreviation) ?? [];
      return {
        abbreviation: lawAlone,
        section,
        sectionType: 'Paragraph',
        ...(inArticle !== undefined && { article: normalizeArticleNumber(inArticle) }),
        ...(gazetteRef !== undefined && { gazetteRef }),
      };
    }
    article = {
      abbreviation,
      section,
      sectionType: 'Artikel',
      ...(gazetteRef !== undefined && { gazetteRef }),
    };
    if (firstSign < head.index) break;
  }
  return article;
}

/**
 * A word a sentence puts before or after a cite ("gemäß § 6 DSG", "im Sinne des Art 8 EMRK"): the
 * prepositions, articles, conjunctions, and signals ("vgl.", "siehe") decisions write there. None
 * is a law's name, though RIS matches many of them in unrelated titles. Capitalized at most, so an
 * abbreviation in capitals is never one. On law-first norms, uppercase "S." stays untouched so
 * Salzburg abbreviations ("S. BG § 1", "gemäß S. BG § 1") are never stripped.
 */
const CASE_FOLDED_SENTENCE_WORDS =
  String.raw`ab am an ans auch auf aufgrund aus außer bei beim betreffend beziehungsweise bezüglich bis bzw\.? das dass dem den der des die durch ein eine einem einen einer eines entgegen entsprechend etwa für gegen gegenüber gem\.? gemaess gemäss gemäß hinsichtlich i\.?\s?S\.?\s?[dv]\.? i\.?\s?V\.?\s?m\.? im in insb\.? insbesondere laut lt\.? mit nach neben noch oder ohne samt seit siehe sowie trotz über und unter vergleiche vgl\.? vom von vor weder wegen wie wonach zu zufolge zum zur zwischen`
    .split(' ')
    .map((word) => `[${word.charAt(0).toUpperCase()}${word.charAt(0)}]${word.slice(1)}`)
    .join('|');
const SENTENCE_WORD = `(?:${CASE_FOLDED_SENTENCE_WORDS}|[Ss]\\.|Sinne?|Grund(?:lage)?|Hinblick|Maßgabe|Verbindung)`;
const LAW_FIRST_SENTENCE_WORD = `(?:${CASE_FOLDED_SENTENCE_WORDS}|s\\.|Sinne?|Grund(?:lage)?|Hinblick|Maßgabe|Verbindung)`;
const LEAD_IN = new RegExp(String.raw`^(?:${SENTENCE_WORD}\s+)+`);
const LAW_FIRST_LEAD_IN = new RegExp(String.raw`^(?:${LAW_FIRST_SENTENCE_WORD}\s+)+`);
const SENTENCE_WORDS_ONLY = new RegExp(String.raw`^${SENTENCE_WORD}(?:\s+${SENTENCE_WORD})*$`);
/**
 * The Artikel a cite opens with when a § follows it ("Art. 2 § 6 DSG", "Art. V § 1 GGG",
 * "Artikel 2, § 6 DSG"). The § stands in that Artikel, so a comma between them joins no list;
 * "u" does ("Art. 2 u § 6 DSG").
 */
const SECTION_IN_ARTICLE = new RegExp(
  String.raw`^${ARTIKEL}\s*(\d+(?:[a-zA-Z]|\s(?![Uu])[a-zA-Z])?|${ROMAN_ARTIKEL_NUMBER})\s*(?:,\s*)?(?=§+\s*\d)`,
);
/** A cite opening with its provision, spelled out or not. */
const OPENS_WITH_PROVISION = new RegExp(`^(?:§|${SPELLED_PROVISION})`);

/**
 * A cite without the words of the sentence it was copied from, when a provision or an explicit
 * law-first norm citation follows them ("gemäß § 6 DSG", "gemäß DSG § 6", "im Sinne des DSG § 6"):
 * bare whole-law titles, titles with internal prepositions, and uppercase Salzburg "S. <Abbr>"
 * prefixes ("S. BG § 1", "gemäß S. BG § 1") stay intact.
 */
function dropLeadIn(cite: string): string {
  const sectionRest = cite.replace(LEAD_IN, '');
  if (sectionRest !== cite && OPENS_WITH_PROVISION.test(sectionRest)) return sectionRest;
  const lawRest = cite.replace(LAW_FIRST_LEAD_IN, '');
  return lawRest !== cite && LAW_START.test(lawRest) && NORM_EXPLICIT.test(lawRest)
    ? lawRest
    : cite;
}

/** Lowercase German definite article directly before the law in section-first cites and lists. */
const LEADING_ARTICLE = /^(?:des|der|dem|den|das|die)\s+/;

function dropLeadingArticle(law: string): string {
  return law.replace(LEADING_ARTICLE, '');
}

/**
 * Parse a norm citation into an abbreviation and optional §/Artikel number. Handles both
 * orders: section-first ("§ 6 DSG", "Art 10 B-VG") and abbreviation-first ("DSG §1",
 * "EMRK Art8", "DSG §22 Abs1") — the latter is the shape ris_search_case_law emits in its
 * `norms_cited` output, so a cited norm round-trips straight back into this lookup. Sub-provision
 * refs (Abs / Z / lit / Satz / "(1)", spelled out or not) are dropped either way — RIS filters on
 * the §/Artikel number only, and the document carries every Absatz — and a parse whose
 * abbreviation is itself a lone sub-provision, or only words of the sentence around the cite
 * ("§ 4, die"), is no parse. Read a bare provision ("Art6 Abs1") before trying law names, since
 * the abbreviation fallback would otherwise take "Art 6" for a title.
 *
 * A comma-joined entry ("DSG §1, §24", as VfGH headnotes cite several provisions of one law)
 * parses its first provision, carrying the rest in `others` as their own cites; an entry joining
 * full norms with ". " ("ZPO §179. ZPO §275 Abs2", as OGH headnotes do) parses its first norm the
 * same way. An EU recital cite, in either order ("DSGVO ErwGr47", "ErwGr 47 DSGVO"), parses to its
 * act and recital number, so the route can name the act.
 */
function parseNorm(input: string): NormParse | SectionOnly | null {
  const trimmed = input.trim();
  if (citesAmendingActArtikel(trimmed)) return null;
  const cite = readSpelledOut(dropLeadIn(trimmed));
  if (cite !== trimmed && citesAmendingActArtikel(cite)) return null;
  const [opening = '', article] = SECTION_IN_ARTICLE.exec(cite) ?? [];
  const s = cite.slice(opening.length);
  const parsed =
    parseSectionOnly(s) ??
    parseChain(s, article) ??
    parseJoined(s, article) ??
    readProvisionList(s) ??
    parseSingle(s);
  if (parsed === null || !('abbreviation' in parsed)) return parsed;
  const { abbreviation } = parsed;
  if (SUB_PROVISION.test(abbreviation) || SENTENCE_WORDS_ONLY.test(abbreviation)) return null;
  const normalized = normalizeGenitiveLawTitle(abbreviation);
  const withLaw = normalized === abbreviation ? parsed : { ...parsed, abbreviation: normalized };
  return article === undefined ? withLaw : { ...withLaw, article: normalizeArticleNumber(article) };
}

/** End of a spaced letter suffix: whitespace, list punctuation (not a hyphenated word like B-VG), or end. */
const SUFFIX_END = String.raw`(?=\s|[,–&]|-(?![A-Za-zÄÖÜäöüß])|$)`;
/** A joiner "u" before another provision ("§§ 6 u 7 DSG"), never a section suffix ("§ 6 u DSG"). */
const JOINER_U_BEFORE_PROVISION = String.raw`[Uu]\s+(?:§+\s*\d|${ARTIKEL}\s*(?:\d|${ROMAN_ARTIKEL_NUMBER})|\d|${ROMAN_ARTIKEL_NUMBER}|${SUB_PROVISION_TOKEN})`;
const FIRST_PROVISION = new RegExp(
  String.raw`(?:(?<!§)(?<para>§)(?<plural>§)?§*\s*(?<paraNum>\d+)(?:(?<paraCompact>[a-zA-Z])(?![A-Za-zÄÖÜäöüß0-9])|\s(?![Zz]\.?\s*\d)(?!f${SUFFIX_END})(?!${JOINER_U_BEFORE_PROVISION})(?<paraSpaced>[a-zA-Z])${SUFFIX_END})?|(?<![A-Za-zÄÖÜäöüß])${ARTIKEL}\s*(?:(?<artNum>\d+)(?:(?<artCompact>[a-zA-Z])(?![A-Za-zÄÖÜäöüß0-9])|\s(?![Zz]\.?\s*\d)(?!f${SUFFIX_END})(?!${JOINER_U_BEFORE_PROVISION})(?<artSpaced>[a-zA-Z])${SUFFIX_END})?|(?<artRoman>${ROMAN_ARTIKEL_NUMBER})))`,
);
/** A § immediately following a bare law+Artikel ("DSG Art. 2 § 6", "GGG Art. 5, § 1"). */
const IMMEDIATE_PARAGRAPH = new RegExp(
  String.raw`^(?:\s*,\s*|\s+)§(?<plural>§)?§*\s*(?<num>\d+)(?:(?<compact>[a-zA-Z])(?![A-Za-zÄÖÜäöüß0-9])|\s(?![Zz]\.?\s*\d)(?!f${SUFFIX_END})(?!${JOINER_U_BEFORE_PROVISION})(?<spaced>[a-zA-Z])${SUFFIX_END})?`,
);
const LIST_ITEM_END = String.raw`(?=\s|[-,–&(]|$|${ATTACHED_SUB_PROVISION_TOKEN})`;
const SUB_REF = new RegExp(String.raw`\s*${SUB_PROVISION_TOKEN}${LIST_ITEM_END}`, 'y');
const JOINER = String.raw`(?:[,–&-]|${WORD_JOINER})\s*`;
const LIST_JOIN = new RegExp(String.raw`\s*${JOINER}`, 'y');
const NEXT_SECTION = new RegExp(
  String.raw`(?:(?:§+\s*|${ARTIKEL}\s*)?\d+(?!\d)(?:[a-zA-Z]{1,2}(?![A-Za-zÄÖÜäöüß0-9])|\s(?![Zz]\.?\s*\d)(?!${JOINER_U_BEFORE_PROVISION})[a-zA-Z]${SUFFIX_END})?|${ARTIKEL}\s*${ROMAN_ARTIKEL_NUMBER})${LIST_ITEM_END}`,
  'y',
);
const NEXT_ROMAN_SECTION = new RegExp(
  String.raw`${ROMAN_ARTIKEL_NUMBER}(?=\s|[,–&(]|-(?=${ROMAN_ARTIKEL_NUMBER}|\d)|$|${ATTACHED_SUB_PROVISION_TOKEN})`,
  'y',
);
const NEXT_LETTER = /[a-z]{1,2}\)?(?=\s|[,–&-]|$)/y;
const LEADING_FOLLOWING = new RegExp(String.raw`^\s+(ff?)\.?${SUFFIX_END}`);
const TRAILING_FOLLOWING = new RegExp(String.raw`\s+ff?\.?${SUFFIX_END}`, 'y');
const NEXT_NORM = new RegExp(
  String.raw`${JOINER}(?=(?:§+\s*\d|${ARTIKEL}\s*(?:\d|${ROMAN_ARTIKEL_NUMBER})))`,
);
const LEADING_WORD_JOINER = new RegExp(String.raw`^\s*${WORD_JOINER}\s*`);
const ORDINAL_AT = new RegExp(String.raw`(?:${ORDINAL_WORD}|\d+\.)(?=\s|[,–&-]|$)`, 'y');
const ORDINAL_JOIN_AT = new RegExp(ORDINAL_JOIN, 'y');
const WORD_ORDINAL_NOUN_AT = new RegExp(
  String.raw`${ORDINAL_WORD}\s+${ORDINAL_SUB_PROVISION_NOUN}${LIST_ITEM_END}`,
  'y',
);
const NUM_ORDINAL_NOUN_AT = new RegExp(
  String.raw`\d+\.\s*${ORDINAL_SUB_PROVISION_NOUN}${LIST_ITEM_END}`,
  'y',
);

/**
 * Match a coordinated ordinal sub-provision sharing one trailing noun ("zweiter und fünfter Fall",
 * "1., 2. und 5. Fall", "1. bis 3. Fall", "2.-5. Fall") starting at `start`. Returns the index
 * after the noun, or `undefined` when none starts there. Scans strictly forward with sticky
 * tokens so repeated ordinals without a noun stay linear.
 */
function scanCoordinatedOrdinalSub(s: string, start: number): number | undefined {
  let pos = start;
  while (pos < s.length && isWhitespaceChar(s.charAt(pos))) pos++;
  ORDINAL_AT.lastIndex = pos;
  if (!ORDINAL_AT.test(s)) return undefined;
  pos = ORDINAL_AT.lastIndex;
  while (pos < s.length) {
    ORDINAL_JOIN_AT.lastIndex = pos;
    if (!ORDINAL_JOIN_AT.test(s)) return undefined;
    pos = ORDINAL_JOIN_AT.lastIndex;
    WORD_ORDINAL_NOUN_AT.lastIndex = pos;
    if (WORD_ORDINAL_NOUN_AT.test(s)) return WORD_ORDINAL_NOUN_AT.lastIndex;
    NUM_ORDINAL_NOUN_AT.lastIndex = pos;
    if (NUM_ORDINAL_NOUN_AT.test(s)) return NUM_ORDINAL_NOUN_AT.lastIndex;
    ORDINAL_AT.lastIndex = pos;
    if (!ORDINAL_AT.test(s)) return undefined;
    pos = ORDINAL_AT.lastIndex;
  }
  return undefined;
}

/**
 * Advance linearly past any sub-provisions, coordinated ordinal lists, trailing `f`/`ff`, and
 * joined list items starting at `start`. Sticky regexes run only at `cursor` and roll back on an
 * unmatched joiner so repeated tokens stay O(n).
 */
function scanProvisionTail(
  s: string,
  start: number,
  isRoman: boolean,
): { readonly cursor: number; readonly joined: boolean; readonly sub: boolean } {
  let cursor = start;
  let joined = false;
  let sub = false;
  const take = (pattern: RegExp) => {
    pattern.lastIndex = cursor;
    if (!pattern.test(s)) return false;
    cursor = pattern.lastIndex;
    return true;
  };
  const takeCoordinatedOrdinal = () => {
    const nextPos = scanCoordinatedOrdinalSub(s, cursor);
    if (nextPos === undefined) return false;
    cursor = nextPos;
    return true;
  };
  while (cursor < s.length) {
    if (take(SUB_REF)) {
      sub = true;
      continue;
    }
    if (takeCoordinatedOrdinal()) {
      sub = true;
      joined = true;
      continue;
    }
    if ((joined || sub) && take(TRAILING_FOLLOWING)) {
      joined = true;
      continue;
    }
    const end = cursor;
    if (
      !take(LIST_JOIN) ||
      !(
        take(NEXT_SECTION) ||
        (isRoman && take(NEXT_ROMAN_SECTION)) ||
        take(SUB_REF) ||
        takeCoordinatedOrdinal() ||
        (sub && take(NEXT_LETTER))
      )
    ) {
      cursor = end;
      break;
    }
    joined = true;
  }
  return { cursor, joined, sub };
}

/**
 * A law may follow the first provision or the whole list. Consume only joins with a
 * provision on the right, so "Maß- und Eichgesetz" stays intact. Sticky matches run only
 * at the cursor, never again inside the token they consumed. A cite opening with one provision
 * and its sub-provisions is read here too: its law comes next, whatever number follows that
 * ("Art 10 Abs 1 B-VG idF 3. WÄG Art 2").
 */
function readProvisionList(s: string): NormParse | SectionOnly | null {
  const first = FIRST_PROVISION.exec(s);
  const groups = first?.groups;
  if (!first || !groups) return null;
  let isParagraph = groups.para !== undefined;
  let isPluralParagraph = groups.plural !== undefined;
  let isRoman = groups.artRoman !== undefined;
  let digits =
    groups.artRoman !== undefined
      ? romanToArabic(groups.artRoman)
      : (groups.paraNum ?? groups.artNum);
  if (digits === undefined) return null;
  let letter = isParagraph
    ? (groups.paraCompact ?? groups.paraSpaced)
    : (groups.artCompact ?? groups.artSpaced);
  let start = first.index + first[0].length;
  let before = s.slice(0, start);
  let rest = s.slice(start);
  const leading = first.index === 0;
  // Advance law-first bare Art. N across an immediate § M ("DSG Art. 2 § 6 iVm § 7") so
  // trailing joiners and second laws are captured while keeping the Artikel on the parsed head.
  if (!leading && !isParagraph && LAW_AND_ARTICLE.test(before)) {
    const nested = IMMEDIATE_PARAGRAPH.exec(rest);
    if (nested?.groups?.num !== undefined) {
      start += nested[0].length;
      before = s.slice(0, start);
      rest = s.slice(start);
      isParagraph = true;
      isPluralParagraph = nested.groups.plural !== undefined;
      isRoman = false;
      digits = nested.groups.num;
      letter = nested.groups.compact ?? nested.groups.spaced;
    }
  }
  const following = LEADING_FOLLOWING.exec(rest);
  const suffix = following?.[1] === 'f' && !isPluralParagraph && !isRoman && letter === undefined;
  const afterHead = start + (following?.[0].length ?? 0);
  const { cursor, joined, sub } = scanProvisionTail(s, afterHead, isRoman);
  // The first list can share a title, followed by a separate citation with its own law.
  const tail = s.slice(cursor);
  let next: RegExpExecArray | null = null;
  if (leading) {
    next = NEXT_NORM.exec(tail);
  } else {
    const joinedNorm = LEADING_WORD_JOINER.exec(tail);
    if (joinedNorm !== null) {
      const afterJoin = tail.slice(joinedNorm[0].length);
      if (LAW_START.test(afterJoin) && PROVISION_AFTER_LAW.test(afterJoin)) next = joinedNorm;
    }
  }
  if (!joined && !(leading && sub) && !following && !next) return null;
  const law = tail.slice(0, next?.index).trim();
  const section = `${digits}${letter ?? ''}${suffix ? 'f' : ''}`;
  const omitted = joined
    ? s.slice(suffix ? afterHead : start, cursor).trim()
    : following && !suffix
      ? 'and following'
      : undefined;
  // A complete list with no law must not fall through to a title search for "Abs 1-3".
  if (leading && !law) {
    return cursor === s.length && omitted
      ? { marker: isParagraph ? '§' : 'Art', number: section, omitted }
      : null;
  }
  let single: NormParse | null;
  if (leading) {
    const { gazetteRef, law: abbreviation } = stripSectionFirstLaw(law);
    if (!abbreviation) return null;
    single = withCitedVersion(
      {
        abbreviation,
        section,
        sectionType: isParagraph ? 'Paragraph' : 'Artikel',
        ...(gazetteRef !== undefined && { gazetteRef }),
      },
      ` ${law}`,
    );
  } else {
    const head = suffix ? `${before} f` : before;
    const base = parseSingle(head);
    const tailText = next ? tail.slice(0, next.index) : tail;
    const gazetteRef =
      base !== null && base.gazetteRef === undefined ? gazetteRefFromTail(tailText) : undefined;
    single = withCitedVersion(
      base !== null && gazetteRef !== undefined ? { ...base, gazetteRef } : base,
      next ? s.slice(0, cursor) : s,
    );
  }
  if (!single) return null;
  return {
    ...single,
    ...(suffix && isParagraph && single.section?.endsWith('f') && { spacedF: true }),
    ...(omitted && { omitted }),
    ...(next && { others: [tail.slice(next.index + next[0].length)] }),
  };
}

function omittedProvisions(
  { omitted, others }: Pick<NormParse, 'omitted' | 'others'>,
  searchedFirst = true,
): string {
  if (!omitted) return othersPhrase(others);
  const search = searchedFirst ? ' Only the first provision was searched.' : '';
  const note =
    omitted === 'and following'
      ? ` The citation means “and following”.${search}`
      : `${search} The remainder was not resolved: ${omitted}.`;
  return note + othersPhrase(others);
}

/**
 * What a law's name has to carry to be searched. RIS drops a `Titel` without a Latin letter
 * ("!!!", "数据保护法") from the search and matches every law in force.
 */
const LATIN_LETTER = /\p{Script=Latin}/u;

/** A §/Artikel number, or an EU recital, cited without a law. */
interface SectionOnly {
  readonly marker: '§' | 'Art' | 'ErwGr';
  readonly number: string;
  readonly omitted?: string;
}

/**
 * The provision a cite names when it names no law ("Art6 Abs1" → Art 6, "Erwägungsgrund 47" →
 * ErwGr 47), else `null`.
 */
function parseSectionOnly(s: string): SectionOnly | null {
  const section = INITIAL_PROVISION.exec(s);
  if (section) {
    const number = provisionNumber(s, section, 'alone');
    if (number !== undefined) return { marker: section[1] === undefined ? 'Art' : '§', number };
  }
  const recital = RECITAL_ONLY.exec(s);
  if (recital?.[1] !== undefined) return { marker: 'ErwGr', number: recital[1] };
  return null;
}

/**
 * Leading §/Artikel head for `sectionFirstLaw` (sticky, matched at start or right after a
 * leading `Art. N` container in `SECTION_IN_ARTICLE`).
 */
const SECTION_FIRST_SUFFIX = String.raw`(?:[a-zA-Z](?![A-Za-zÄÖÜäöüß0-9])|\s(?![Zz]\.?\s*\d)(?!f${SUFFIX_END})(?!${JOINER_U_BEFORE_PROVISION})[a-zA-Z]${SUFFIX_END})?`;
const SECTION_FIRST_HEAD_AT = new RegExp(
  String.raw`(?:§+\s*\d+${SECTION_FIRST_SUFFIX}|${ARTIKEL}\s*(?:\d+${SECTION_FIRST_SUFFIX}|(?<artRoman>${ROMAN_ARTIKEL_NUMBER})))`,
  'y',
);
const SECTION_FIRST_FOLLOWING_AT = /(?:\s*ff\.?|\s+f\.?)(?=\s|[,;.)]|$)/y;
const STARTS_WITH_WORD_JOINER = new RegExp(String.raw`^${WORD_JOINER}(?:\s|$)`);
const WORD_JOINER_ONLY = new RegExp(`^${WORD_JOINER}$`);
const IVM_JOINER = /^(?:i\.?\s*v\.?\s*m\.?|in\s+verbindung\s+mit)$/i;
const TITLE_INTERNAL_JOINER = /^(?:und|oder|sowie)$/i;
const FOLLOWING_ONLY = /^ff?\.?$/i;
const NON_LAW_MODIFIER = /^(?:jeweils|zuletzt|u\.?\s*a\.?|etc\.?|usw\.?|a\.?\s*F\.?|n\.?\s*F\.?)$/i;
const BARE_SUB_KEYWORD = new RegExp(
  String.raw`^(?:(?:[Aa][Bb][Ss](?:[Aa][Tt][Zz](?:[Ee][Ss])?|(?:[äÄ]|[Aa][Ee])[Tt][Zz][Ee][Nn]?)?|[Zz](?:[Ii](?:[Ff]{1,2}(?:[Ee][Rr][Nn]?)?)?)?|[Nn][Rr]|[Nn][Uu][Mm][Mm][Ee][Rr][Nn]?|TP|[Tt][Aa][Rr][Ii][Ff][Pp][Oo][Ss][Tt](?:[Ee][Nn])?|(?:[Ss][Uu][Bb]-?)?[Ll][Ii][Tt](?:[Ee][Rr][Aa])?|[Bb][Uu][Cc][Hh][Ss][Tt](?:[Aa][Bb][Ee][Nn]?)?|[Aa][Bb][Ss][Cc][Hh][Nn](?:[Ii][Tt][Tt][Ee]?)?)\.?|${ORDINAL_SUB_PROVISION_NOUN})$`,
);
const ORDINAL_ONLY_SEP_AT = new RegExp(String.raw`(?:${ORDINAL_JOIN}|\s+)`, 'y');

/** True when `text` consists exclusively of one or more ordinals (never a law name). */
function isOrdinalsOnly(text: string): boolean {
  let pos = 0;
  ORDINAL_AT.lastIndex = 0;
  if (!ORDINAL_AT.test(text)) return false;
  pos = ORDINAL_AT.lastIndex;
  while (pos < text.length) {
    ORDINAL_ONLY_SEP_AT.lastIndex = pos;
    if (!ORDINAL_ONLY_SEP_AT.test(text)) return false;
    pos = ORDINAL_ONLY_SEP_AT.lastIndex;
    ORDINAL_AT.lastIndex = pos;
    if (!ORDINAL_AT.test(text)) return false;
    pos = ORDINAL_AT.lastIndex;
  }
  return true;
}

type SectionFirstAnalysis =
  | { readonly article?: string; readonly kind: 'own_law'; readonly law: string }
  | { readonly kind: 'gazette_act' };

/**
 * Scan a section-first segment (`§ 28 Abs. 1 VwGVG`, `Art. 8 EMRK`, `Art. 5 § 1 GGG`) linearly
 * past its leading provision, optional `f`/`ff`, and sub-provisions for a trailing law name.
 * Strips definite articles, version/current-version markers, and promulgation gazettes, stops
 * before joined norms, and never reads sub-provisions, ordinals, `f`/`ff`, joiners, version
 * markers, or bare gazettes as a law. Distinguishes a definite-article gazette reference
 * (`§ 5 des BGBl. Nr. 51/1991`) so it blocks `LAW_AND_ARTICLE` merges without switching laws.
 */
function sectionFirstLaw(segment: string): SectionFirstAnalysis | undefined {
  const trimmed = segment.trim();
  if (!trimmed) return undefined;
  let cursor = 0;
  let article: string | undefined;
  const openingArticle = SECTION_IN_ARTICLE.exec(trimmed);
  if (openingArticle?.[1] !== undefined) {
    article = normalizeArticleNumber(openingArticle[1]);
    cursor = openingArticle[0].length;
  }
  SECTION_FIRST_HEAD_AT.lastIndex = cursor;
  const head = SECTION_FIRST_HEAD_AT.exec(trimmed);
  if (head === null) return undefined;
  const isRoman = head.groups?.artRoman !== undefined;
  cursor = SECTION_FIRST_HEAD_AT.lastIndex;

  SECTION_FIRST_FOLLOWING_AT.lastIndex = cursor;
  if (SECTION_FIRST_FOLLOWING_AT.test(trimmed)) cursor = SECTION_FIRST_FOLLOWING_AT.lastIndex;

  cursor = scanProvisionTail(trimmed, cursor, isRoman).cursor;

  if (cursor >= trimmed.length || !isWhitespaceChar(trimmed.charAt(cursor))) return undefined;
  const rawTail = trimmed.slice(cursor).trim();
  if (!rawTail || STARTS_WITH_WORD_JOINER.test(rawTail)) return undefined;

  const versionIndex = findSpecificVersionClause(rawTail, true)?.index ?? rawTail.length;
  const scanRange = rawTail.slice(0, versionIndex);
  const firstProvIdx = NORM_EXPLICIT.exec(scanRange)?.index;
  const withinParen = withinParenTest(scanRange);
  let joinerCut = rawTail.length;
  for (const match of scanRange.matchAll(JOINER_MATCH)) {
    if (firstProvIdx !== undefined && match.index >= firstProvIdx) break;
    if (withinParen(match.index)) continue;
    const prevEnd = skipTrailingSpaces(scanRange, match.index);
    if (match[0].toLowerCase() === 'und' && scanRange.charAt(prevEnd - 1) === '-') continue;
    if (IVM_JOINER.test(match[0])) {
      joinerCut = match.index;
      break;
    }
    if (firstProvIdx !== undefined) {
      joinerCut = match.index;
    }
  }
  const beforeJoiner = rawTail.slice(0, joinerCut).trimEnd();
  if (!beforeJoiner) return undefined;

  const withoutArticle = dropLeadingArticle(beforeJoiner);
  const hadLeadingArticle = withoutArticle !== beforeJoiner;
  const { gazetteRef, law: rawLaw } = stripLawTail(withoutArticle);
  const law = rawLaw.trim();
  if (!law) {
    return hadLeadingArticle && gazetteRef !== undefined ? { kind: 'gazette_act' } : undefined;
  }
  if (gazetteRef !== undefined && isGenericActKind(law)) {
    return { kind: 'gazette_act' };
  }
  if (
    !LAW_START.test(law) ||
    !LATIN_LETTER.test(law) ||
    /^[a-zäöüß]$/.test(law) ||
    SUB_PROVISION.test(law) ||
    BARE_SUB_KEYWORD.test(law) ||
    FOLLOWING_ONLY.test(law) ||
    WORD_JOINER_ONLY.test(law) ||
    SENTENCE_WORDS_ONLY.test(law) ||
    NON_LAW_MODIFIER.test(law) ||
    isOrdinalsOnly(law)
  ) {
    return undefined;
  }
  return { kind: 'own_law', law, ...(article !== undefined && { article }) };
}

const ORDINAL_LED_START = new RegExp(`^${ORDINAL_LED_WORD}`);
/** Joiners that never appear inside a law's own title ("iVm", "in Verbindung mit", "bzw."). */
const NON_TITLE_JOINER_WORD = /^(?:i\.?\s*v\.?\s*m\.?|in\s+verbindung\s+mit|bzw\.?)$/i;
/** Joiners that commonly appear inside an Austrian law's own title (`und`, `oder`, `sowie`, `u.`). */
const SECTION_FIRST_TITLE_JOINER = /^(?:und|oder|sowie|u\.?)$/i;
/** A single word joiner or sentence preposition right before a provision — never a law name. */
const SINGLE_NON_LAW_CONNECTOR = new RegExp(`^(?:${WORD_JOINER}|${LAW_FIRST_SENTENCE_WORD})$`);

interface ParenSpan {
  readonly end: number;
  readonly start: number;
}

/**
 * Maximal balanced `(...)` spans in `s`, sorted by `start` and disjoint, computed in one
 * linear pass. Unmatched openers never produce a span, so unclosed `(` never swallows the rest.
 */
function balancedParenSpans(s: string): readonly ParenSpan[] {
  const stack: number[] = [];
  const spans: ParenSpan[] = [];
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code === 40) {
      stack.push(i);
    } else if (code === 41) {
      const start = stack.pop();
      if (start === undefined) continue;
      while ((spans.at(-1)?.start ?? -1) > start) spans.pop();
      spans.push({ start, end: i });
    }
  }
  return spans;
}

/**
 * Monotonic predicate testing whether `index` lies strictly inside a precomputed balanced
 * `(...)` span. Callers query ascending indices for O(n) total work.
 */
function withinParenSpans(spans: readonly ParenSpan[]): (index: number) => boolean {
  if (spans.length === 0) return () => false;
  let at = 0;
  return (index) => {
    while ((spans[at]?.end ?? Number.POSITIVE_INFINITY) < index) at++;
    const span = spans[at];
    return span !== undefined && span.start < index && index < span.end;
  };
}

/**
 * Monotonic predicate testing whether `index` lies strictly inside a balanced `(...)` span.
 * Callers query ascending indices for O(n) total work.
 */
function withinParenTest(s: string): (index: number) => boolean {
  return s.includes('(') ? withinParenSpans(balancedParenSpans(s)) : () => false;
}

/**
 * Inverted Austrian Bundesland adjective closing a comma-inverted state title (", Tiroler",
 * ", Vorarlberger", ", Steiermärkisches", ", Tiroler (TBO 2022)"): never opens a new law.
 */
const INVERTED_STATE_ADJECTIVE =
  /^(?:burgenl(?:ä|ae)ndische[rs]?|k(?:ä|ae)rntner|nieder(?:ö|oe)sterreichische[rs]?|ober(?:ö|oe)sterreichische[rs]?|salzburger|stei(?:erm(?:ä|ae)rk|r)ische[rs]?|tiroler|vorarlberger|wiener)(?:\s+\([^()]+\))?$/i;
/** Generic RIS inverted Art.-15a-B-VG agreement suffix with no topic words of its own. */
const BARE_ART15A_SUFFIX =
  /^(?:vereinbarung|vereinb\.)\s+(?:gem(?:äß|aess|äss|\.)\s+)?art\.?\s*15a\s+b-vg$/i;
/** Ordinal-only subordinate act suffix (", Erste Durchführungsverordnung", ", 2. Novelle"). */
const BARE_ORDINAL_SUBORDINATE = new RegExp(
  String.raw`^(?:${ORDINAL_WORD}|\d+\.)\s+(?:durchführungsverordnung|novelle|änderung|abänderung|kundmachung)$`,
  'i',
);
const LAW_HEAD_CLAUSE_BREAK = new Set([
  'am',
  'an',
  'auf',
  'aus',
  'bei',
  'beim',
  'betr.',
  'betreffend',
  'bezüglich',
  'das',
  'dem',
  'den',
  'der',
  'des',
  'die',
  'durch',
  'ein',
  'eine',
  'einem',
  'einen',
  'einer',
  'eines',
  'für',
  'gegen',
  'gegenüber',
  'gem.',
  'gemäß',
  'hinsichtlich',
  'im',
  'in',
  'laut',
  'lt.',
  'mit',
  'nach',
  'ohne',
  'samt',
  'über',
  'unter',
  'vom',
  'von',
  'vor',
  'wodurch',
  'womit',
  'zu',
  'zum',
  'zur',
  'zwischen',
]);
const LAW_HEAD_NOUN =
  /(?:gesetzbuch|gesetz|verordnung|verordn\.?|ordnung|vertrag|statut|übereinkommen|uebereinkommen|abkommen|kundmachung|änderung|abänderung|durchführung|aufhebung|novelle|satzung|konvention|charta|beschluss|erlass|entschließung|vereinbarung|vereinb\.?|richtlinie)$/i;
const SHORTENED_LAW_TOKEN = /[a-zäöüß](?:VO|OG|G|O|V)\.?$/;
const LEADING_LAW_PREFIX =
  /^(?:(?:bgld|burgenl|ktn|krnt|k(?:ä|ae)rntn?|n(?:ö|oe)|o(?:ö|oe)|sbg|salzbg?|slbg|stmk|steierm|steir|tir|vlbg|vbg|vorarlbg?|wr|allg|österr|oesterr|st)\.?|s\.)\s+/i;
const BARE_PREFIX_ONLY =
  /^(?:bgld|burgenl|ktn|krnt|k(?:ä|ae)rntn?|n(?:ö|oe)|o(?:ö|oe)|sbg|salzbg?|slbg|stmk|steierm|steir|tir|vlbg|vbg|vorarlbg?|wr|allg|österr|oesterr|st|s)\.?$/i;
const STATE_NAME_LOWER = new Set(RIS_STATES.map((s) => s.name.toLowerCase()));
const SPACED_UPPER_ABBREVIATION = /^[A-ZÄÖÜ]{1,6}(?: [A-ZÄÖÜ]{1,6}){1,2}$/;

/**
 * True when `clean` is a single-token law abbreviation (optionally after an ordinal or state
 * prefix and optionally followed by a 4-digit year or `[für] <State>`), or a short spaced
 * uppercase federal abbreviation (`IG L`, `BFA VG`), such as `B-VG`, `AVG 1991`, `Stmk. BauG`,
 * `Oö. AOG`, `S. BVB-KG`, `1. COVID-19-JuBG`, `BO für Wien`, `Geo.`.
 * Rejects plain Title-Case German words (`Tiroler`, `Soziales`, `Arbeit`) and multi-word tails.
 */
function isCompactLawAbbreviation(clean: string): boolean {
  let core = clean
    .replace(/^\d+\.\s?/, '')
    .replace(LEADING_LAW_PREFIX, '')
    .trim();
  const yearTok = readTrailingWord(core, core.length);
  if (yearTok !== undefined && /^\d{4}$/.test(yearTok.word)) {
    core = core.slice(0, yearTok.start).trimEnd();
  }
  const stateTok = readTrailingWord(core, core.length);
  if (stateTok !== undefined && STATE_NAME_LOWER.has(stateTok.word.toLowerCase())) {
    let trimmed = core.slice(0, stateTok.start).trimEnd();
    const prepTok = readTrailingWord(trimmed, trimmed.length);
    if (prepTok !== undefined && prepTok.word.toLowerCase() === 'für') {
      trimmed = trimmed.slice(0, prepTok.start).trimEnd();
    }
    if (trimmed !== '') core = trimmed;
  }
  if (core.length < 2 || !LATIN_LETTER.test(core) || BARE_PREFIX_ONLY.test(core)) return false;
  let hasSpace = false;
  for (let i = 0; i < core.length; i++) {
    if (isWhitespaceChar(core.charAt(i))) {
      hasSpace = true;
      break;
    }
  }
  if (hasSpace) {
    return core.length <= 20 && SPACED_UPPER_ABBREVIATION.test(core) && /[A-ZÄÖÜ]{2}/.test(core);
  }
  for (let i = 1; i < core.length; i++) {
    if (/[A-ZÄÖÜ]/.test(core.charAt(i))) return true;
  }
  return core.endsWith('.') && /^[A-ZÄÖÜ]/.test(core);
}

/**
 * Scan `clean` up to its first clause break in O(|clean|), reporting whether a nominative legal
 * act head noun or shortened law suffix appeared before it and whether a clause break followed.
 */
function scanLawHead(clean: string): {
  readonly hasClauseBreak: boolean;
  readonly hasHeadNoun: boolean;
} {
  let i = 0;
  let hasHeadNoun = false;
  while (i < clean.length) {
    while (i < clean.length && isWhitespaceChar(clean.charAt(i))) i++;
    if (i >= clean.length) break;
    const start = i;
    while (i < clean.length && !isWhitespaceChar(clean.charAt(i))) i++;
    const token = clean.slice(start, i);
    if (LAW_HEAD_CLAUSE_BREAK.has(token.toLowerCase())) {
      return { hasClauseBreak: true, hasHeadNoun };
    }
    if (!hasHeadNoun) {
      const bare = token.endsWith(',') ? token.slice(0, -1) : token;
      const tail = bare.length > 24 ? bare.slice(-24) : bare;
      if (LAW_HEAD_NOUN.test(tail) || SHORTENED_LAW_TOKEN.test(tail)) {
        hasHeadNoun = true;
      }
    }
  }
  return { hasClauseBreak: false, hasHeadNoun };
}

/**
 * True when `raw` names an independent law or opens a law title (`B-VG`, `AVG`, `Abgabengesetz`,
 * `Bauordnung 2022`, `Verordnung des Bundesministers für Arbeit`, `Stmk. BauG`) rather than a
 * comma/joiner continuation tail (`Tiroler`, `Gesundheit und Soziales`, `Soziales`,
 * `Vereinbarung gemäß Art. 15a B-VG`). Runs in O(|raw|).
 */
function isStandaloneLawHead(raw: string): boolean {
  const candidate = dropLeadingArticle(raw.trim());
  const clean = lawOf(candidate, false).trim();
  if (
    !clean ||
    !/^(?:\d+\.\s?)?(?:[A-ZÄÖÜ]|e[A-ZÄÖÜ])/.test(clean) ||
    INVERTED_STATE_ADJECTIVE.test(clean) ||
    BARE_ART15A_SUFFIX.test(clean) ||
    BARE_ORDINAL_SUBORDINATE.test(clean) ||
    SUB_PROVISION.test(clean) ||
    BARE_SUB_KEYWORD.test(clean) ||
    SENTENCE_WORDS_ONLY.test(clean) ||
    NON_LAW_MODIFIER.test(clean) ||
    isOrdinalsOnly(clean)
  ) {
    return false;
  }
  if (readLawPair(clean) !== undefined || resolveFederalAlias(clean) !== undefined) {
    return true;
  }
  return isCompactLawAbbreviation(clean) || scanLawHead(clean).hasHeadNoun;
}

/** Index of the first qualifying after-law provision outside balanced parens in `scope`, or -1. */
function findFirstDirectProvision(scope: string, parenSpans: readonly ParenSpan[]): number {
  const insideParen = withinParenSpans(parenSpans);
  for (const match of scope.matchAll(AFTER_LAW)) {
    if (insideParen(match.index)) continue;
    const prev = readTrailingWord(scope, match.index);
    if (
      prev === undefined ||
      prev.word.endsWith(',') ||
      !/[A-Za-zÄÖÜäöüß0-9).]$/.test(prev.word) ||
      SINGLE_NON_LAW_CONNECTOR.test(prev.word)
    ) {
      continue;
    }
    if (provisionNumber(scope, match, 'after-law') !== undefined) {
      return match.index;
    }
  }
  return -1;
}

/**
 * Return the law text preceding the opening direct provision when `raw` opens directly with a
 * law-first norm (`FPG § 52`, `StPO §252`, `Bgld. BauG § 1`, `Gesetz über Arbeit und Soziales § 5`),
 * or `undefined` when it is a title tail before a joiner (`BauG iVm § 42 AVG`, `BVB-KG und AVG § 42`,
 * `BauO 1996 und AVG § 42`, `Gesundheit und Soziales iVm AVG § 5`), a title phrase citing another
 * provision (`Vereinbarung gemäß Art. 15a B-VG`), or a comma-spanning fragment with
 * `allowCommaBeforeProvision` false. Runs in O(|raw|).
 */
function directLawFirstHead(
  raw: string,
  allowCommaBeforeProvision: boolean,
  allowDateStart = false,
): string | undefined {
  const text = raw.trim();
  if (!text || SECTION_LEAD.test(text) || STARTS_WITH_WORD_JOINER.test(text)) return undefined;
  if (!(allowDateStart ? ORDINAL_LED_START : LAW_START).test(text)) return undefined;

  const parenSpans = text.includes('(') ? balancedParenSpans(text) : [];
  let firstComma = -1;
  if (text.includes(',')) {
    const insideParen = withinParenSpans(parenSpans);
    for (let i = 0; i < text.length; i++) {
      if (text.charCodeAt(i) === 44 && !insideParen(i)) {
        firstComma = i;
        break;
      }
    }
  }

  let firstProvIdx =
    firstComma >= 0 ? findFirstDirectProvision(text.slice(0, firstComma), parenSpans) : -1;
  if (firstProvIdx < 0) {
    if (firstComma >= 0 && !allowCommaBeforeProvision) return undefined;
    firstProvIdx = findFirstDirectProvision(text, parenSpans);
  }
  if (firstProvIdx < 0) return undefined;

  const insideParenJoin = withinParenSpans(parenSpans);
  const beforeProv = text.slice(0, firstProvIdx);
  const joiners: { readonly end: number; readonly start: number }[] = [];
  for (const jm of beforeProv.matchAll(JOINER_MATCH)) {
    if (insideParenJoin(jm.index)) continue;
    const prevEnd = skipTrailingSpaces(beforeProv, jm.index);
    if (jm[0].toLowerCase() === 'und' && beforeProv.charAt(prevEnd - 1) === '-') continue;
    if (NON_TITLE_JOINER_WORD.test(jm[0])) return undefined;
    if (SECTION_FIRST_TITLE_JOINER.test(jm[0])) {
      joiners.push({ start: jm.index, end: jm.index + jm[0].length });
    }
  }
  if (joiners.length > 0) {
    const leading = scanLawHead(beforeProv.slice(0, joiners[0]?.start ?? 0));
    if (!(leading.hasHeadNoun && leading.hasClauseBreak)) {
      for (let j = 0; j < joiners.length; j++) {
        const from = joiners[j]?.end ?? 0;
        const to = j + 1 < joiners.length ? (joiners[j + 1]?.start ?? firstProvIdx) : firstProvIdx;
        if (isStandaloneLawHead(beforeProv.slice(from, to))) return undefined;
      }
    }
  }

  return beforeProv.trimEnd();
}

/**
 * True when `raw` opens directly with a law-first norm (`FPG § 52`, `StPO §252`,
 * `Bgld. BauG § 1`), or — when `allowCommaBeforeProvision` is true — a bare law followed by a
 * comma and a lawless provision (`DSG, § 6`).
 */
function opensLawFirstNorm(
  raw: string,
  allowCommaBeforeProvision: boolean,
  allowDateStart = false,
): boolean {
  const text = raw.trim();
  if (!text || SECTION_LEAD.test(text) || STARTS_WITH_WORD_JOINER.test(text)) return false;
  if (!(allowDateStart ? ORDINAL_LED_START : LAW_START).test(text)) return false;

  if (allowCommaBeforeProvision && text.includes(',')) {
    const parenSpans = text.includes('(') ? balancedParenSpans(text) : [];
    const insideParen = withinParenSpans(parenSpans);
    for (let i = 0; i < text.length; i++) {
      if (text.charCodeAt(i) === 44 && !insideParen(i)) {
        const beforeComma = text.slice(0, i).trim();
        const afterComma = text.slice(i + 1).trim();
        if (INITIAL_PROVISION.test(afterComma)) {
          return isBareLaw(lawOf(beforeComma)) && sectionFirstLaw(afterComma) === undefined;
        }
        break;
      }
    }
  }

  return directLawFirstHead(text, allowCommaBeforeProvision, allowDateStart) !== undefined;
}

type SegmentState = 'closed_provision' | 'opening_law' | 'section_first';

/**
 * Determine the trailing norm state of one comma-free interval so `provisionSegments` knows
 * whether a following comma can still belong to an open title (`opening_law` / `section_first`)
 * or follows a completed provision (`closed_provision`).
 */
function segmentStateAfter(
  part: string,
  explicit: boolean,
  directLawFirst: boolean,
  prevState: SegmentState | undefined,
): SegmentState {
  if (explicit || directLawFirst) {
    const split = splitJoinedSegment(part, false);
    const tail = split.joined.at(-1) ?? split.base;
    if (SECTION_LEAD.test(tail)) {
      return sectionFirstLaw(tail) !== undefined ? 'section_first' : 'closed_provision';
    }
    return 'closed_provision';
  }
  if (prevState === undefined) return 'opening_law';
  const withinParen = withinParenTest(part);
  let lastIvmEnd = -1;
  for (const m of part.matchAll(JOINER_MATCH)) {
    if (!withinParen(m.index) && IVM_JOINER.test(m[0])) lastIvmEnd = m.index + m[0].length;
  }
  if (lastIvmEnd >= 0) {
    const afterIvm = part.slice(lastIvmEnd).trim();
    if (SECTION_LEAD.test(afterIvm)) {
      return sectionFirstLaw(afterIvm) !== undefined ? 'section_first' : 'closed_provision';
    }
    if (opensLawFirstNorm(afterIvm, false)) return 'closed_provision';
  }
  return prevState;
}

/**
 * Inspect disjoint intervals between commas (outside balanced parentheses). Tracks the current
 * segment's state — `opening_law` (law-first title before its provision), `section_first` (an
 * open section-first law name where title commas stay intact), or `closed_provision` (a norm
 * whose provision already ended) — so single- and multi-comma titles stay intact in first and
 * later positions while comma-introduced laws and bare laws before `, §`/`Art.` still split.
 */
function provisionSegments(entry: string): string[] {
  const withinParen = withinParenTest(entry);
  const boundIdx: number[] = [];
  for (const boundary of entry.matchAll(PROVISION_BOUNDARY)) {
    if (withinParen(boundary.index)) continue;
    boundIdx.push(boundary.index);
  }
  if (boundIdx.length === 0) return [entry.trim()];

  const partCount = boundIdx.length + 1;
  const parts: string[] = new Array<string>(partCount);
  const explicit: boolean[] = new Array<boolean>(partCount);
  const directLawHeads: (string | undefined)[] = new Array<string | undefined>(partCount);
  const directLawFirst: boolean[] = new Array<boolean>(partCount);
  const isNonLawTail: boolean[] = new Array<boolean>(partCount);

  for (let i = 0; i < partCount; i++) {
    const from = i === 0 ? 0 : (boundIdx[i - 1] ?? 0) + 1;
    const to = i < boundIdx.length ? (boundIdx[i] ?? entry.length) : entry.length;
    const part = entry.slice(from, to).trim();
    parts[i] = part;
    const isExp = INITIAL_PROVISION.test(part);
    explicit[i] = isExp;
    const lawHead = isExp ? undefined : directLawFirstHead(part, false);
    directLawHeads[i] = lawHead;
    directLawFirst[i] = lawHead !== undefined;
    if (i > 0) {
      SUB_AT.lastIndex = 0;
      isNonLawTail[i] =
        isAfterLawCommaTail(entry, boundIdx[i - 1] ?? -1) ||
        SUB_AT.test(part) ||
        BARE_SUB_KEYWORD.test(part) ||
        NON_LAW_MODIFIER.test(part);
    } else {
      isNonLawTail[i] = false;
    }
  }

  /**
   * True when interval `i` opens a law-first norm (possibly spanning title commas) or a bare law
   * followed by an explicit lawless provision (`DSG § 6, B-VG, Art 9`, `AVG § 5, Verordnung …, § 3`).
   */
  const reachesProvision = new Uint8Array(partCount);
  for (let i = partCount - 1; i >= 0; i--) {
    if (explicit[i]) continue;
    if (directLawFirst[i]) {
      reachesProvision[i] = 1;
      continue;
    }
    const part = parts[i] ?? '';
    if (i > 0 && isNonLawTail[i]) continue;
    if (!LAW_START.test(part) || STARTS_WITH_WORD_JOINER.test(part)) continue;
    if (i + 1 < partCount) {
      if (reachesProvision[i + 1] === 1) {
        reachesProvision[i] = 1;
      } else if (
        explicit[i + 1] &&
        readTrailingBareLaw(part) !== undefined &&
        sectionFirstLaw(parts[i + 1] ?? '') === undefined
      ) {
        reachesProvision[i] = 1;
      }
    }
  }

  /**
   * Indices `i >= 1` that genuinely open a new norm after an open `section_first` segment:
   * a self-contained law-first norm (`FPG § 52`), the opening interval of a comma-bearing
   * law-first norm (`Abgabengesetz, Tiroler § 1`, `Verordnung …, Gesundheit und Soziales § 3`),
   * or a standalone bare law before a lawless explicit provision (`B-VG, Art 9`). First-position
   * title continuations (`§ 1 Abgabengesetz, Tiroler, § 2`, `§ 3 Verordnung …, Gesundheit und
   * Soziales, § 4`) stay unsplit. Computed in one right-to-left O(n) pass.
   */
  const opensAfterSectionFirst = new Uint8Array(partCount);
  let tailKind: 'before_lawless_exp' | 'need_bare_law_head' | 'need_law_first_head' | 'none' =
    'none';
  let earliestLawFirstCandidate = -1;
  const flushPendingLawFirst = () => {
    if (tailKind === 'need_law_first_head' && earliestLawFirstCandidate >= 0) {
      opensAfterSectionFirst[earliestLawFirstCandidate] = 1;
    }
    earliestLawFirstCandidate = -1;
  };
  for (let i = partCount - 1; i >= 1; i--) {
    const part = parts[i] ?? '';
    if (explicit[i]) {
      flushPendingLawFirst();
      tailKind = sectionFirstLaw(part) === undefined ? 'before_lawless_exp' : 'none';
      continue;
    }
    if (isNonLawTail[i]) {
      flushPendingLawFirst();
      tailKind = 'none';
      continue;
    }
    if (directLawFirst[i]) {
      flushPendingLawFirst();
      if (isStandaloneLawHead(directLawHeads[i] ?? '')) {
        opensAfterSectionFirst[i] = 1;
        tailKind = 'none';
      } else {
        tailKind = 'need_law_first_head';
        earliestLawFirstCandidate = i;
      }
      continue;
    }
    if (!LAW_START.test(part) || STARTS_WITH_WORD_JOINER.test(part)) {
      flushPendingLawFirst();
      tailKind = 'none';
      continue;
    }
    if (tailKind === 'before_lawless_exp') {
      if (readTrailingBareLaw(part) === undefined) {
        tailKind = 'none';
      } else if (isStandaloneLawHead(part)) {
        opensAfterSectionFirst[i] = 1;
        tailKind = 'none';
      } else {
        tailKind = 'need_bare_law_head';
      }
    } else if (tailKind === 'need_bare_law_head') {
      if (INVERTED_STATE_ADJECTIVE.test(part)) {
        tailKind = 'none';
      } else if (readTrailingBareLaw(part) !== undefined && isStandaloneLawHead(part)) {
        opensAfterSectionFirst[i] = 1;
        tailKind = 'none';
      }
    } else if (tailKind === 'need_law_first_head') {
      if (INVERTED_STATE_ADJECTIVE.test(part)) {
        flushPendingLawFirst();
        tailKind = 'none';
      } else if (isStandaloneLawHead(part)) {
        opensAfterSectionFirst[i] = 1;
        tailKind = 'none';
        earliestLawFirstCandidate = -1;
      } else {
        earliestLawFirstCandidate = i;
      }
    }
  }
  flushPendingLawFirst();

  const segments: string[] = [];
  let start = 0;
  let segState: SegmentState = segmentStateAfter(
    parts[0] ?? '',
    explicit[0] === true,
    directLawFirst[0] === true,
    undefined,
  );
  for (let i = 1; i < partCount; i++) {
    const part = parts[i] ?? '';
    const isExp = explicit[i] === true;
    const isLaw = directLawFirst[i] === true;
    const nonLaw = isNonLawTail[i] === true;
    const splitHere =
      isExp ||
      (!nonLaw &&
        ((segState === 'closed_provision' && reachesProvision[i] === 1) ||
          (segState === 'section_first' && opensAfterSectionFirst[i] === 1)));
    if (splitHere) {
      const boundary = boundIdx[i - 1] ?? 0;
      segments.push(entry.slice(start, boundary).trim());
      start = boundary + 1;
      segState = segmentStateAfter(part, isExp, isLaw, undefined);
    } else {
      segState = segmentStateAfter(part, false, !nonLaw && isLaw, segState);
    }
  }
  segments.push(entry.slice(start).trim());
  return segments;
}

/**
 * A comma-joined entry as its first provision with the law, and each later one as written. The
 * comma after a law alone sets its provision off ("AVG 1991, §42, §44") and joins nothing, as
 * does a comma between a bare law+Artikel and a lawless `§` inside it ("GGG Art. 5, § 1"). When
 * the `§` segment carries its own law or a definite-article gazette reference ("DSG Art. 2, § 28
 * VwGVG", "DSG Art. 2, § 5 des Bundesgesetzes BGBl. Nr. 51/1991"), it stays separate.
 */
function splitProvisions(entry: string): { readonly first: string; readonly later: string[] } {
  const [rawFirst = '', second, ...rest] = provisionSegments(entry);
  if (second === undefined) return { first: rawFirst, later: [] };
  const lawAlone =
    isBareLaw(lawOf(rawFirst)) &&
    !SECTION_LEAD.test(rawFirst) &&
    !PROVISION_AFTER_LAW.test(rawFirst);
  let first = lawAlone ? `${rawFirst} ${second}` : rawFirst;
  let later = lawAlone ? rest : [second, ...rest];
  if (
    later[0] !== undefined &&
    /^§/.test(later[0]) &&
    sectionFirstLaw(splitJoinedSegment(later[0], later.length > 1).base) === undefined
  ) {
    // "Art 2 DSG, § 6" and "DSG Art 2, § 6" both locate § 6 inside the Artikel.
    const leading = SECTION_FIRST_ARTIKEL.exec(first);
    const head =
      leading?.index === 0 && leading[2] && readTrailingBareLaw(leading[2]) === leading[2]
        ? `${leading[2]} Art ${leading[1]}`
        : first;
    if (LAW_AND_ARTICLE.test(head)) {
      first = `${head} ${later[0]}`;
      later = later.slice(1);
    }
  }
  return { first, later };
}

const JOINER_MATCH = new RegExp(String.raw`(?<=\s)${WORD_JOINER}(?=\s)`, 'g');
const LAW_CAPITAL_START = /^(?:\d+\.\s?)?[A-ZÄÖÜ]/;
const OPENS_WITH_ARTIKEL = new RegExp(`^${ARTIKEL}`);

/** Extract a clean bare law name from a trailing `<WORD_JOINER> <bare law>` segment tail. */
function readTrailingBareLaw(raw: string): string | undefined {
  const candidate = dropLeadingArticle(raw.trim());
  const cleanLaw = lawOf(candidate, false);
  if (
    !cleanLaw ||
    !LAW_CAPITAL_START.test(cleanLaw) ||
    !isBareLaw(cleanLaw) ||
    SECTION_LEAD.test(candidate) ||
    PROVISION_AFTER_LAW.test(candidate) ||
    SUB_PROVISION.test(candidate) ||
    SENTENCE_WORDS_ONLY.test(candidate)
  ) {
    return undefined;
  }
  return cleanLaw;
}

/** True when a provisionless interval can open a multi-word law title joined by `und`/`oder`/`sowie`. */
function isTitleContinuationCandidate(raw: string): boolean {
  const candidate = dropLeadingArticle(raw.trim());
  return (
    candidate !== '' &&
    LAW_CAPITAL_START.test(candidate) &&
    !SUB_PROVISION.test(candidate) &&
    !BARE_SUB_KEYWORD.test(candidate) &&
    !SENTENCE_WORDS_ONLY.test(candidate) &&
    !isOrdinalsOnly(candidate)
  );
}

interface JoinedSegmentSplit {
  readonly base: string;
  readonly joined: readonly string[];
  readonly trailingBareLaw?: string;
}

/**
 * True when `text` enters a specific version clause after its first explicit provision
 * (`StVO 1960 § 5 idF BGBl. I Nr. 122/2022`, `DSG § 5, zuletzt geändert durch …`), as opposed
 * to a version clause placed before the provision (`ABGB idF 2. ErwSchG § 254`).
 */
function entersTrailingVersion(text: string): boolean {
  const version = findSpecificVersionClause(` ${text}`, true);
  if (version === null) return false;
  const firstProv = NORM_EXPLICIT.exec(text)?.index;
  return firstProv === undefined || version.index - 1 > firstProv;
}

/** True when `text` (after any leading definite article) opens directly with a gazette prefix. */
function startsWithGazettePrefix(text: string): boolean {
  GAZETTE_PREFIX_AT.lastIndex = 0;
  return GAZETTE_PREFIX_AT.test(dropLeadingArticle(text));
}

/**
 * Split one comma segment along its `<WORD_JOINER>` boundaries (skipping suspended-hyphen
 * `- und` and keeping internal version-clause joiners intact while allowing `iVm` or `§`-bearing
 * norms after a version clause to exit it) in one linear pass. Extracts joined self-contained
 * norms (law-first and section-first), joined same-law provisions, and — when another comma item
 * follows — a trailing bare law ("DSG §5 iVm B-VG" before ", Art 9").
 */
function splitJoinedSegment(segment: string, hasFollowingComma: boolean): JoinedSegmentSplit {
  const withinParen = withinParenTest(segment);
  const tokens: { readonly end: number; readonly start: number; readonly word: string }[] = [];
  for (const match of segment.matchAll(JOINER_MATCH)) {
    if (withinParen(match.index)) continue;
    const prevEnd = skipTrailingSpaces(segment, match.index);
    if (match[0].toLowerCase() === 'und' && segment.charAt(prevEnd - 1) === '-') continue;
    tokens.push({ end: match.index + match[0].length, start: match.index, word: match[0] });
  }
  if (tokens.length === 0) return { base: segment, joined: [] };

  const intervalCount = tokens.length + 1;
  const starts = new Int32Array(intervalCount);
  const ends = new Int32Array(intervalCount);
  const texts: string[] = new Array<string>(intervalCount);
  const hasProv: boolean[] = new Array<boolean>(intervalCount);
  let firstProv = -1;
  for (let j = 0; j < intervalCount; j++) {
    const start = j === 0 ? 0 : (tokens[j - 1]?.end ?? 0);
    const end = j < tokens.length ? (tokens[j]?.start ?? segment.length) : segment.length;
    const text = segment.slice(start, end).trim();
    const explicit =
      NORM_EXPLICIT.test(text) &&
      (SECTION_LEAD.test(text) ||
        opensLawFirstNorm(dropLeadingArticle(text), true) ||
        RECITAL_ONLY.test(text) ||
        RECITAL_FIRST.test(text) ||
        RECITAL_AFTER.test(text));
    starts[j] = start;
    ends[j] = end;
    texts[j] = text;
    hasProv[j] = explicit;
    if (explicit && firstProv < 0) firstProv = j;
  }
  if (firstProv < 0) return { base: segment, joined: [] };

  const pieceStartIntervals: number[] = [0];
  let lastProvIdx = firstProv;
  let lastSeenProvIdx = firstProv;
  let inVersion = entersTrailingVersion(texts[firstProv] ?? '');
  for (let j = firstProv + 1; j < intervalCount; j++) {
    const currentText = texts[j] ?? '';
    if (!hasProv[j]) {
      if (!inVersion && findSpecificVersionClause(` ${currentText}`, true) !== null) {
        inVersion = true;
      }
      continue;
    }
    let candidateStartInterval = j;
    if (!SECTION_LEAD.test(currentText)) {
      const currentLawHead = directLawFirstHead(dropLeadingArticle(currentText), true);
      if (currentLawHead === undefined || !isStandaloneLawHead(currentLawHead)) {
        let k = j;
        while (k - 1 > lastSeenProvIdx) {
          const joiner = tokens[k - 1];
          const prevText = texts[k - 1] ?? '';
          if (
            joiner !== undefined &&
            TITLE_INTERNAL_JOINER.test(joiner.word) &&
            isTitleContinuationCandidate(prevText)
          ) {
            k--;
            if (isStandaloneLawHead(prevText)) break;
          } else {
            break;
          }
        }
        candidateStartInterval = k;
      }
    }
    lastSeenProvIdx = j;
    const pieceStartPos = starts[candidateStartInterval] ?? 0;
    const pieceEndPos = ends[j] ?? segment.length;
    const probeText = segment.slice(pieceStartPos, pieceEndPos).trim();
    const probeLaw = dropLeadingArticle(probeText);
    const boundaryJoiner = tokens[candidateStartInterval - 1];
    const allowedPastVersion =
      !inVersion ||
      (!startsWithGazettePrefix(probeText) &&
        ((boundaryJoiner !== undefined && IVM_JOINER.test(boundaryJoiner.word)) ||
          probeText.includes('§') ||
          (!/^\d+\./.test(probeLaw) &&
            (!SECTION_LEAD.test(probeText) || sectionFirstLaw(probeText)?.kind === 'own_law'))));
    const valid =
      allowedPastVersion &&
      (SECTION_LEAD.test(probeText) ||
        (opensLawFirstNorm(probeLaw, true) && parseAbbreviationFirst(probeLaw) !== null));
    if (valid) {
      pieceStartIntervals.push(candidateStartInterval);
      lastProvIdx = j;
      inVersion = entersTrailingVersion(probeText);
    } else if (!inVersion && findSpecificVersionClause(` ${currentText}`, true) !== null) {
      inVersion = true;
    }
  }

  let trailingBareLaw: string | undefined;
  let lastIncludedInterval = intervalCount - 1;
  if (hasFollowingComma && lastProvIdx < intervalCount - 1) {
    const trailingJoiner = tokens[intervalCount - 2];
    const lastPieceHead = texts[pieceStartIntervals.at(-1) ?? 0] ?? '';
    const trailingCandidate = texts[intervalCount - 1] ?? '';
    const titleInternalJoiner =
      SECTION_LEAD.test(lastPieceHead) &&
      trailingJoiner !== undefined &&
      SECTION_FIRST_TITLE_JOINER.test(trailingJoiner.word) &&
      !isStandaloneLawHead(trailingCandidate);
    const allowedBare =
      !titleInternalJoiner &&
      (!inVersion || (trailingJoiner !== undefined && IVM_JOINER.test(trailingJoiner.word)));
    if (allowedBare) {
      const bare = readTrailingBareLaw(trailingCandidate);
      if (bare !== undefined) {
        trailingBareLaw = bare;
        lastIncludedInterval = intervalCount - 2;
      }
    }
  }

  const pieces: string[] = [];
  for (let p = 0; p < pieceStartIntervals.length; p++) {
    const startIdx = pieceStartIntervals[p] ?? 0;
    const nextStartIdx = pieceStartIntervals[p + 1];
    const endIdx = nextStartIdx !== undefined ? nextStartIdx - 1 : lastIncludedInterval;
    if (endIdx < startIdx) continue;
    const slice = segment.slice(starts[startIdx] ?? 0, ends[endIdx] ?? segment.length).trim();
    if (slice !== '') pieces.push(slice);
  }
  const [base = segment, ...joined] = pieces;
  return { base, joined, ...(trailingBareLaw !== undefined && { trailingBareLaw }) };
}

/**
 * Split and parse a comma-joined entry (or comma-less entry joining another
 * law via `<WORD_JOINER>`), handling joined self-contained norms (law-first and section-first),
 * joined same-law provisions, non-last trailing bare laws, own-law section-first comma items,
 * and Artikel propagation onto later lawless `§` items.
 */
function parseJoinedParts(
  s: string,
  article?: string,
): { readonly first: string; readonly head: NormParse } | null {
  const { first, later } = splitProvisions(s);
  const hasLater = later.length > 0;
  const firstSplit = splitJoinedSegment(first, hasLater);
  const headText = firstSplit.base;
  const sectionFirst = SECTION_LEAD.test(headText);
  if (!hasLater) {
    if (firstSplit.joined.length === 0 && !(SECTION_LEAD.test(s) && !sectionFirst)) return null;
    const hasOtherLaw = firstSplit.joined.some(
      (piece) => !SECTION_LEAD.test(piece) || sectionFirstLaw(piece) !== undefined,
    );
    /** A version or original publication interrupts the ordinary list scan before the joiner. */
    if (
      !hasOtherLaw &&
      !sectionFirst &&
      firstSplit.joined.length > 0 &&
      gazetteRefFromTail(headText) === undefined &&
      ![headText, ...firstSplit.joined.slice(0, -1)].some(
        (piece) => findDropClause(piece, true) !== null || OLD_OR_NEW_ANYWHERE.test(piece),
      )
    )
      return null;
  }
  if (sectionFirst && sectionFirstLaw(headText) === undefined) return null;
  const rawHead = sectionFirst ? parseSingle(headText) : parseAbbreviationFirst(headText);
  if (rawHead === null) return null;
  const listHead = sectionFirst || !hasLater ? readProvisionList(headText) : null;
  const parsedHead = listHead !== null && 'abbreviation' in listHead ? listHead : rawHead;

  let activeLaw = normalizeGenitiveLawTitle(parsedHead.abbreviation);
  let activeGazette = isGenericActKind(activeLaw) ? parsedHead.gazetteRef : undefined;
  let activeArticle = article === undefined ? parsedHead.article : normalizeArticleNumber(article);
  let lawSwitched = false;
  let justSwitchedBareLaw = false;
  let pendingBareArticle:
    | { readonly article: string; readonly law: string; readonly text: string }
    | undefined;
  const sameLawParts: string[] = [headText];
  const others: string[] = [];

  const flushPendingArticle = () => {
    if (pendingBareArticle === undefined) return;
    others.push(pendingBareArticle.text);
    activeLaw = pendingBareArticle.law;
    activeArticle = undefined;
    pendingBareArticle = undefined;
  };

  const holdBareArticle = (candidate: string): boolean => {
    const match = LAW_AND_ARTICLE.exec(candidate);
    if (match?.[1] === undefined || match[2] === undefined) return false;
    pendingBareArticle = {
      article: normalizeArticleNumber(match[2]),
      law: match[1],
      text: candidate.replace(/,\s*$/, ''),
    };
    return true;
  };

  const processItem = (rawPiece: string, allowPendingArticle: boolean) => {
    const piece = rawPiece.trim();
    if (!piece) return;
    if (SECTION_LEAD.test(piece)) {
      const sf = sectionFirstLaw(piece);
      if (sf !== undefined) {
        flushPendingArticle();
        others.push(piece);
        if (sf.kind === 'own_law') {
          activeLaw = sf.law;
          activeArticle = sf.article;
          activeGazette = undefined;
        }
        lawSwitched = true;
        justSwitchedBareLaw = false;
        return;
      }
      if (pendingBareArticle !== undefined && /^§/.test(piece)) {
        others.push(`${pendingBareArticle.text} ${piece}`);
        activeLaw = pendingBareArticle.law;
        activeArticle = pendingBareArticle.article;
        pendingBareArticle = undefined;
        justSwitchedBareLaw = false;
        return;
      }
      flushPendingArticle();
      const wasSwitchedBareLaw = justSwitchedBareLaw;
      justSwitchedBareLaw = false;
      if (
        wasSwitchedBareLaw &&
        allowPendingArticle &&
        OPENS_WITH_ARTIKEL.test(piece) &&
        holdBareArticle(`${activeLaw} ${piece}`)
      ) {
        return;
      }
      if (OPENS_WITH_ARTIKEL.test(piece)) activeArticle = undefined;
      const prefix =
        activeArticle !== undefined && /^§/.test(piece)
          ? `${activeLaw} Art ${activeArticle}`
          : activeLaw;
      const cite = `${prefix} ${piece}`;
      others.push(lawSwitched && activeGazette ? inheritPublication(cite, activeGazette) : cite);
      if (!lawSwitched) sameLawParts.push(piece);
      return;
    }

    flushPendingArticle();
    justSwitchedBareLaw = false;
    const cleaned = dropLeadingArticle(piece);
    let parsed = parseAbbreviationFirst(cleaned);
    if (parsed === null) {
      const lastComma = cleaned.lastIndexOf(',');
      if (lastComma >= 0) parsed = parseAbbreviationFirst(cleaned.slice(0, lastComma));
      if (parsed === null) {
        const firstComma = cleaned.indexOf(',');
        if (firstComma >= 0 && firstComma !== lastComma) {
          parsed = parseAbbreviationFirst(cleaned.slice(0, firstComma));
        }
      }
    }
    if (parsed === null) {
      others.push(cleaned);
      return;
    }
    lawSwitched = true;
    activeGazette = isGenericActKind(parsed.abbreviation) ? parsed.gazetteRef : undefined;
    if (allowPendingArticle && holdBareArticle(cleaned)) return;
    others.push(cleaned);
    activeLaw = parsed.abbreviation;
    activeArticle = parsed.article;
  };

  const switchToBareLaw = (law: string) => {
    flushPendingArticle();
    activeLaw = law;
    activeGazette = undefined;
    activeArticle = undefined;
    lawSwitched = true;
    justSwitchedBareLaw = true;
  };

  const applySplitTail = (split: JoinedSegmentSplit, hasFollowingComma: boolean) => {
    for (const [j, piece] of split.joined.entries()) {
      const isLast = j === split.joined.length - 1;
      processItem(piece, hasFollowingComma && isLast && split.trailingBareLaw === undefined);
    }
    if (split.trailingBareLaw !== undefined) switchToBareLaw(split.trailingBareLaw);
  };

  applySplitTail(firstSplit, hasLater);
  for (const [i, rawItem] of later.entries()) {
    const hasFollowingComma = i + 1 < later.length;
    if (hasFollowingComma && !SECTION_LEAD.test(rawItem) && !PROVISION_AFTER_LAW.test(rawItem)) {
      switchToBareLaw(dropLeadingArticle(rawItem));
      continue;
    }
    const split = splitJoinedSegment(rawItem, hasFollowingComma);
    processItem(
      split.base,
      hasFollowingComma && split.joined.length === 0 && split.trailingBareLaw === undefined,
    );
    applySplitTail(split, hasFollowingComma);
  }
  flushPendingArticle();

  let resolvedHead = parsedHead;
  if (resolvedHead.gazetteRef === undefined && isGenericActKind(resolvedHead.abbreviation)) {
    for (let i = 1; i < sameLawParts.length; i++) {
      const ref = gazetteRefFromTail(sameLawParts[i] ?? '');
      if (ref !== undefined) {
        resolvedHead = { ...resolvedHead, gazetteRef: ref };
        break;
      }
    }
  }
  if (resolvedHead.gazetteRef && isGenericActKind(resolvedHead.abbreviation)) {
    // The publication can close the list. Its scope ends at the first change of law.
    for (let i = 0; i < sameLawParts.length - 1; i++) {
      const cite = others[i];
      if (cite) others[i] = inheritPublication(cite, resolvedHead.gazetteRef);
    }
  }
  const head = withCitedVersion(resolvedHead, sameLawParts.join(', '));
  return head === null ? null : { first: headText, head: { ...head, others } };
}

/** Keep the act's identifying gazette before any later amendment in a standalone retry. */
function inheritPublication(cite: string, original: string): string {
  if (gazetteRefFromTail(cite)) return cite;
  const at = findDropClause(cite, true)?.index ?? cite.length;
  return `${cite.slice(0, at).trimEnd()} ${original} ${cite.slice(at).trimStart()}`.trimEnd();
}

/**
 * The first provision of a comma-joined entry, the rest as `others`; marked
 * `versionCited` when the first law's provisions name a version.
 */
function parseJoined(s: string, article?: string): NormParse | null {
  return parseJoinedParts(s, article)?.head ?? null;
}

/** Nothing but an optional word joiner — what may stand between two parts of one provision. */
const JOINER_OR_NOTHING = new RegExp(String.raw`^(?:${WORD_JOINER}\s+)?$`);

/**
 * A test for a "." of `s` (its index, and where the text after it starts) that belongs to one
 * provision: it stands inside a sub-provision ("UAbs. 1"), or closes one and another follows
 * ("Abs1. 2. und 5. Fall", "Abs1. und Z 2"). Ask in ascending order; the answers together take
 * one pass over the sub-provisions.
 */
function withinProvisionTest(
  s: string,
  spans = subProvisionSpans(s),
): (dot: number, next: number) => boolean {
  let at = 0;
  return (dot, next) => {
    while ((spans[at]?.end ?? Number.POSITIVE_INFINITY) < dot) at++;
    const span = spans[at];
    if (span === undefined || span.start > dot) return false;
    if (span.end > dot) return true;
    const following = spans[at + 1];
    return following !== undefined && JOINER_OR_NOTHING.test(s.slice(next, following.start));
  };
}

/**
 * Dotted tokens whose dots never split a ". "-chain: version clauses (`i.d.F.`, `i. d. F.`,
 * interior dots of `i.d.g.F.` / `i.d.j.g.F.` plus the trailing dot of `idgF.` / `i.d.g.F.` when
 * followed by a `<WORD_JOINER>` or an amending gazette directly or across an optional article +
 * generic act-kind noun or ordinal amending act, interior dot of `a. F.` / `n. F.` plus the
 * trailing dot of `a.F.` / `n.F.` / `a. F.` / `n. F.` before a `<WORD_JOINER>`, and any ordinal
 * amending act directly after a version clause such as `in der Fassung des 3.` or `zuletzt
 * geändert durch das 3.`), dotted gazette prefixes (`BGBl.`, `Nr.`), and ordinal-led laws
 * (`1. COVID-19-JuBG`, `7. ZPMRK`) directly after a non-range `<WORD_JOINER>` (with `iVm`, an
 * article, or when not immediately following a numeric provision/sub-provision token, so
 * continuation lists like `§§ 5 und 6.` and `Abs 1 Z 1 bis 3 und 4.` still split).
 */
const PROTECTED_CHAIN_PREFIX = new RegExp(
  String.raw`(?<![A-Za-zÄÖÜäöüß])(?:(?<ver>(?:idF|i\.\s*d\.\s*F|[Ii]n\s+der\s+(?:[Ss]tamm)?[Ff]assung|${CHANGE_VERSION_MARKER})(?![A-Za-zÄÖÜäöüß])\.?)|(?<idgf>(?:idj?gF|i\.\s*d\.\s*(?:j\.\s*)?g\.\s*F)(?![A-Za-zÄÖÜäöüß]))|(?<anf>(?<=[\s,(])[an]\.\s?F)(?=\.(?![A-Za-zÄÖÜäöüß])|(?![A-Za-zÄÖÜäöüß.]))|(?<gaz>(?:BGB[lI]|RGBl|StGBl|LGBl(?:Bgld|Ktn|NÖ|OÖ|Sbg|Stmk|Tir|Vbg|W)?|Nr)\.(?!\d))|(?<prefix>(?:[Bb]gld|[Bb]urgenl|[Kk]tn|[Kk]rnt|[Kk](?:ä|ae)rntn?|[Nn](?:[öÖ]|[Oo][Ee])|[Nn]ieder(?:ö|oe)sterr|[Oo](?:[öÖ]|[Oo][Ee])|[Oo]ber(?:ö|oe)sterr|[Ss]bg|[Ss]alzbg?|[Ss]lbg|[Ss]tmk|[Ss]teierm|[Ss]teir|[Tt]ir|[Vv]lbg|[Vv]bg|[Vv]orarlbg?|[Ww]r|[Aa]llg|[Öö]sterr|[Oo]esterr|St|gem|zw|betr|Vereinb|Verordn)\.(?=\s))|(?<salzburg>S\.(?=\s))|(?<date>(?<!\d)\d{1,2}\.(?=\s?[A-Za-zÄÖÜäöüß]))|(?<join>${WORD_JOINER}))`,
  'g',
);
const ARTICLE_AT = /d(?:e[rsnm]|as|ie)\s+/y;
const ORDINAL_AFTER_VERSION_AT = /\d+\./y;
const WORD_JOINER_FOLLOWED_BY_SPACE_AT = new RegExp(String.raw`${WORD_JOINER}(?=\s)`, 'y');
const AMENDING_ACT_WORD_AT = /[A-Za-zÄÖÜäöüß0-9-]+/y;
const ARTIKEL_WORD_AT = new RegExp(String.raw`${ARTIKEL}(?=\s|\d|$)`, 'y');
const ARTIKEL_PROVISION_AT = new RegExp(
  String.raw`${ARTIKEL}\s*(?:\d|${ROMAN_ARTIKEL_NUMBER})`,
  'y',
);
const COMPACT_SECTION_WORD = new RegExp(
  String.raw`^(?:§+\d+[a-zA-Z]?|${ARTIKEL}(?:\d+[a-zA-Z]?|${ROMAN_ARTIKEL_NUMBER}))$`,
);
const PROVISION_NUMBER_WORD = new RegExp(String.raw`^(?:\d+[a-zA-Z]?|${ROMAN_ARTIKEL_NUMBER})$`);
const SECTION_MARKER_WORD = new RegExp(`^(?:§+|${ARTIKEL})$`);
const NUMERIC_CONTINUATION_END = /\d[a-zA-Z]{0,2}\)?$/;

/**
 * True when the token immediately before `prevEnd` can precede a Salzburg `S.` law prefix
 * (punctuation, joiner/sentence word, or a §/Artikel provision head — sub-provisions are checked
 * directly against `subSpans`). Excludes ordinary law words (`§ 1 Foo S. AVG § 42`).
 */
function precedesSalzburgPrefix(s: string, prevEnd: number): boolean {
  const prevCh = s.charAt(prevEnd - 1);
  if (prevCh === '.' || prevCh === ',' || prevCh === '(' || prevCh === ';' || prevCh === ':') {
    return true;
  }
  const prev = readTrailingWord(s, prevEnd);
  if (prev === undefined) return true;
  if (
    WORD_JOINER_ONLY.test(prev.word) ||
    SENTENCE_WORDS_ONLY.test(prev.word) ||
    COMPACT_SECTION_WORD.test(prev.word)
  ) {
    return true;
  }
  if (FOLLOWING_ONLY.test(prev.word)) {
    const beforeFollow = readTrailingWord(s, prev.start);
    return (
      beforeFollow !== undefined &&
      (COMPACT_SECTION_WORD.test(beforeFollow.word) ||
        PROVISION_NUMBER_WORD.test(beforeFollow.word))
    );
  }
  if (PROVISION_NUMBER_WORD.test(prev.word)) {
    const marker = readTrailingWord(s, prev.start);
    return marker !== undefined && SECTION_MARKER_WORD.test(marker.word);
  }
  return false;
}

/**
 * True when the whitespace-delimited token immediately before `joinStart` ends in a numeric
 * provision or sub-provision (`§ 5`, `§ 5a`, `Art 9`, `Abs 1`, `Abs 1)`, `§ 5(1)`, `Z 1 bis 3`),
 * excluding gazette slash numbers (`70/2024`). Used so non-`iVm`, non-article joiners in
 * `. `-chains (`§§ 5 und 6. ZPO § 179`, `Abs 1 Z 1 bis 3 und 4. ZPO § 179`) keep splitting.
 */
function followsNumericContinuation(s: string, joinStart: number): boolean {
  const prev = readTrailingWord(s, joinStart);
  if (prev === undefined || prev.word.includes('/')) return false;
  const tail = prev.word.length > 4 ? prev.word.slice(-4) : prev.word;
  return NUMERIC_CONTINUATION_END.test(tail);
}

/**
 * Scan past a bounded ordinal amending-act title after `i.d.g.F. des 3.` (e.g. `WÄG`, `Novelle`,
 * `ErwSchG,`, `ErwSchG vom 25.4.2017,`) to check whether a gazette prefix directly follows,
 * returning the index of that gazette prefix or `undefined`. Never crosses a dot, a `§`/`Art.`
 * provision, or more than four title words, keeping the scan strictly linear.
 */
function scanAmendingActBeforeGazette(s: string, start: number): number | undefined {
  let pos = skipSpaces(s, start);
  let words = 0;
  while (pos < s.length && words < 4) {
    if (words > 0) {
      const gazPos = skipCommasAndSpaces(s, pos);
      GAZETTE_PREFIX_AT.lastIndex = gazPos;
      if (GAZETTE_PREFIX_AT.test(s)) return gazPos;
      const afterDate = skipActDate(s, gazPos);
      if (afterDate !== undefined) {
        const afterDateGaz = skipCommasAndSpaces(s, afterDate);
        GAZETTE_PREFIX_AT.lastIndex = afterDateGaz;
        return GAZETTE_PREFIX_AT.test(s) ? afterDateGaz : undefined;
      }
    }
    ARTIKEL_WORD_AT.lastIndex = pos;
    if (ARTIKEL_WORD_AT.test(s)) return undefined;
    AMENDING_ACT_WORD_AT.lastIndex = pos;
    if (!AMENDING_ACT_WORD_AT.test(s)) return undefined;
    const nextPos = AMENDING_ACT_WORD_AT.lastIndex;
    if (s.charAt(nextPos) === '.') return undefined;
    words++;
    pos = skipSpaces(s, nextPos);
    if (s.charAt(pos) === ',') {
      const gazPos = skipCommasAndSpaces(s, pos);
      GAZETTE_PREFIX_AT.lastIndex = gazPos;
      return GAZETTE_PREFIX_AT.test(s) ? gazPos : undefined;
    }
  }
  if (words > 0) {
    const gazPos = skipCommasAndSpaces(s, pos);
    GAZETTE_PREFIX_AT.lastIndex = gazPos;
    if (GAZETTE_PREFIX_AT.test(s)) return gazPos;
  }
  return undefined;
}

/**
 * Monotonic test for dots in `s` that belong to a version marker, its amending-act ordinal, a
 * gazette prefix, a German month date (`12. Dezember 1990`), or an ordinal-led law following a
 * word joiner rather than separating two norms. One linear pass over `s`.
 */
function withinProtectedChainSpanTest(
  s: string,
  subSpans = subProvisionSpans(s),
): (dot: number) => boolean {
  const spans: { readonly end: number; readonly start: number }[] = [];
  let subAt = 0;
  const pushSpan = (start: number, end: number) => {
    const prev = spans.at(-1);
    if (prev !== undefined && end <= prev.end) return;
    spans.push({ start, end });
  };
  const hasFollowingJoiner = (afterDot: number): boolean => {
    const pos = skipSpaces(s, afterDot);
    if (pos === afterDot) return false;
    WORD_JOINER_FOLLOWED_BY_SPACE_AT.lastIndex = pos;
    return WORD_JOINER_FOLLOWED_BY_SPACE_AT.test(s);
  };
  let inVersion = false;
  let versionScan = 0;
  let verSpanAt = 0;
  const isInVersionAt = (pos: number): boolean => {
    if (!inVersion) return false;
    while (versionScan < pos) {
      const ch = s.charAt(versionScan);
      if (ch === '§') {
        inVersion = false;
        return false;
      }
      if (ch === '.' && versionScan + 1 < s.length && isWhitespaceChar(s.charAt(versionScan + 1))) {
        while ((spans[verSpanAt]?.end ?? Number.POSITIVE_INFINITY) <= versionScan) verSpanAt++;
        const span = spans[verSpanAt];
        if (span === undefined || span.start > versionScan) {
          inVersion = false;
          return false;
        }
      }
      versionScan++;
    }
    return true;
  };
  for (const m of s.matchAll(PROTECTED_CHAIN_PREFIX)) {
    const start = m.index;
    let end = start + m[0].length;
    if (m.groups?.ver !== undefined) {
      let pos = skipCommasAndSpaces(s, end);
      ARTICLE_AT.lastIndex = pos;
      if (ARTICLE_AT.test(s)) pos = ARTICLE_AT.lastIndex;
      ORDINAL_AFTER_VERSION_AT.lastIndex = pos;
      if (ORDINAL_AFTER_VERSION_AT.test(s)) {
        end = ORDINAL_AFTER_VERSION_AT.lastIndex;
      } else {
        const afterKind = skipGenericActKind(s, pos);
        if (afterKind !== undefined) {
          const gazPos = skipCommasAndSpaces(s, afterKind);
          GAZETTE_PREFIX_AT.lastIndex = gazPos;
          if (GAZETTE_PREFIX_AT.test(s)) end = gazPos;
        }
      }
    } else if (m.groups?.anf !== undefined) {
      if (s.charAt(end) === '.' && hasFollowingJoiner(end + 1)) end += 1;
    } else if (m.groups?.idgf !== undefined && s.charAt(end) === '.') {
      if (hasFollowingJoiner(end + 1)) {
        end += 1;
      } else {
        let pos = skipCommasAndSpaces(s, end + 1);
        ARTICLE_AT.lastIndex = pos;
        const hadArticle = ARTICLE_AT.test(s);
        if (hadArticle) pos = ARTICLE_AT.lastIndex;
        const afterKind = skipGenericActKind(s, pos);
        if (afterKind !== undefined) {
          pos = skipCommasAndSpaces(s, afterKind);
          GAZETTE_PREFIX_AT.lastIndex = pos;
          if (GAZETTE_PREFIX_AT.test(s)) end = pos;
        } else if (hadArticle) {
          ORDINAL_AFTER_VERSION_AT.lastIndex = pos;
          if (ORDINAL_AFTER_VERSION_AT.test(s)) {
            const gazPos = scanAmendingActBeforeGazette(s, ORDINAL_AFTER_VERSION_AT.lastIndex);
            if (gazPos !== undefined) end = gazPos;
          } else {
            GAZETTE_PREFIX_AT.lastIndex = pos;
            if (GAZETTE_PREFIX_AT.test(s)) end = pos;
          }
        } else {
          GAZETTE_PREFIX_AT.lastIndex = pos;
          if (GAZETTE_PREFIX_AT.test(s)) end = pos;
        }
      }
    } else if (m.groups?.salzburg !== undefined) {
      const nextPos = skipSpaces(s, end);
      const nextCh = s.charAt(nextPos);
      ARTIKEL_PROVISION_AT.lastIndex = nextPos;
      if (/[A-ZÄÖÜ]/.test(nextCh) && !ARTIKEL_PROVISION_AT.test(s)) {
        const prevEnd = skipTrailingSpaces(s, start);
        while ((subSpans[subAt]?.end ?? Number.POSITIVE_INFINITY) < prevEnd) subAt++;
        if (
          prevEnd === 0 ||
          subSpans[subAt]?.end === prevEnd ||
          precedesSalzburgPrefix(s, prevEnd)
        ) {
          pushSpan(start, end);
        }
      }
      continue;
    } else if (m.groups?.date !== undefined) {
      const pos = skipSpaces(s, end);
      ACT_DATE_MONTH_WORD_AT.lastIndex = pos;
      if (ACT_DATE_MONTH_WORD_AT.test(s)) {
        const yearPos = skipSpaces(s, ACT_DATE_MONTH_WORD_AT.lastIndex);
        ACT_DATE_YEAR_AT.lastIndex = yearPos;
        if (ACT_DATE_YEAR_AT.test(s)) {
          pushSpan(start, end);
        }
      }
      continue;
    } else if (m.groups?.join !== undefined) {
      if (/^bis$/i.test(m.groups.join)) continue;
      let pos = skipSpaces(s, end);
      if (pos === end) continue;
      ARTICLE_AT.lastIndex = pos;
      const hadArticle = ARTICLE_AT.test(s);
      if (hadArticle) pos = ARTICLE_AT.lastIndex;
      if (
        !hadArticle &&
        !IVM_JOINER.test(m.groups.join) &&
        !isInVersionAt(start) &&
        followsNumericContinuation(s, start)
      ) {
        continue;
      }
      ORDINAL_AFTER_VERSION_AT.lastIndex = pos;
      if (ORDINAL_AFTER_VERSION_AT.test(s)) {
        pushSpan(pos, ORDINAL_AFTER_VERSION_AT.lastIndex);
      }
      continue;
    }
    pushSpan(start, end);
    if (m.groups?.ver !== undefined) {
      inVersion = true;
      versionScan = Math.max(versionScan, end);
    }
  }
  let at = 0;
  return (dot) => {
    while ((spans[at]?.end ?? Number.POSITIVE_INFINITY) <= dot) at++;
    const span = spans[at];
    return span !== undefined && span.start <= dot;
  };
}

type ChainPartState =
  'closed_provision' | 'none' | 'section_first' | 'section_incomplete' | 'unfinished';

/** True when `text` has a `PROVISION_AFTER_LAW` outside balanced parentheses. */
function hasProvisionAfterLawOutsideParens(
  text: string,
  parenSpans?: readonly ParenSpan[],
): boolean {
  const withinParen =
    parenSpans !== undefined ? withinParenSpans(parenSpans) : withinParenTest(text);
  for (const m of text.matchAll(AFTER_LAW)) {
    if (!withinParen(m.index)) return true;
  }
  return false;
}

interface ChainPartProgress {
  readonly standaloneLaw: boolean;
  readonly state: ChainPartState;
}

/**
 * Advance the accumulated chain-part state across one elementary interval between candidate
 * `. ` separators in O(|interval|). Distinguishes a completed law-first norm (`closed_provision`),
 * an open section-first norm (`section_first`, plus whether its law name is already a standalone
 * law head rather than an unlisted dotted prefix), an ordinal-only section head
 * (`section_incomplete`), and a trailing unfinished new law after `,` or a joiner.
 */
function advanceChainPartState(interval: string, prev: ChainPartProgress): ChainPartProgress {
  const trimmed = interval.trim();
  if (!trimmed) return prev;
  if (prev.state === 'section_incomplete') {
    if (LATIN_LETTER.test(trimmed) && !SUB_PROVISION.test(trimmed) && !isOrdinalsOnly(trimmed)) {
      return { standaloneLaw: isStandaloneLawHead(trimmed), state: 'section_first' };
    }
    return prev;
  }

  const parenSpans = trimmed.includes('(') ? balancedParenSpans(trimmed) : [];
  const hasAnyProvision =
    INITIAL_PROVISION.test(trimmed) || hasProvisionAfterLawOutsideParens(trimmed, parenSpans);
  if (!hasAnyProvision) {
    return prev.state === 'section_first' && !prev.standaloneLaw && isStandaloneLawHead(trimmed)
      ? { standaloneLaw: true, state: 'section_first' }
      : prev;
  }

  let lastBreakPos = -1;
  let lastBreakKind: 'comma' | 'ivm' | 'joiner' | undefined;
  let lastBreakIdx = -1;
  if (trimmed.includes(',')) {
    const withinParen = withinParenSpans(parenSpans);
    for (let i = 0; i < trimmed.length; i++) {
      if (trimmed.charCodeAt(i) === 44 && !withinParen(i)) {
        lastBreakPos = i + 1;
        lastBreakKind = 'comma';
        lastBreakIdx = i;
      }
    }
  }
  const withinParenJoin = withinParenSpans(parenSpans);
  for (const m of trimmed.matchAll(JOINER_MATCH)) {
    if (withinParenJoin(m.index)) continue;
    const prevEnd = skipTrailingSpaces(trimmed, m.index);
    if (m[0].toLowerCase() === 'und' && trimmed.charAt(prevEnd - 1) === '-') continue;
    const after = m.index + m[0].length;
    if (after > lastBreakPos) {
      lastBreakPos = after;
      lastBreakKind = IVM_JOINER.test(m[0]) ? 'ivm' : 'joiner';
      lastBreakIdx = m.index;
    }
  }

  const tail = lastBreakPos >= 0 ? trimmed.slice(lastBreakPos).trim() : trimmed;
  if (SECTION_LEAD.test(tail)) {
    const sf = sectionFirstLaw(tail);
    if (sf !== undefined) {
      return {
        standaloneLaw: sf.kind === 'own_law' && isStandaloneLawHead(sf.law),
        state: 'section_first',
      };
    }
    if (lastBreakPos >= 0) return { standaloneLaw: false, state: 'closed_provision' };
    return { standaloneLaw: false, state: 'section_incomplete' };
  }

  if (lastBreakPos >= 0) {
    if (hasProvisionAfterLawOutsideParens(tail)) {
      return { standaloneLaw: false, state: 'closed_provision' };
    }
    if (lastBreakKind === 'comma' && isAfterLawCommaTail(trimmed, lastBreakIdx)) {
      return { standaloneLaw: false, state: 'closed_provision' };
    }
    SUB_AT.lastIndex = 0;
    const tailContinuesProvision =
      !tail ||
      SUB_AT.test(tail) ||
      BARE_SUB_KEYWORD.test(tail) ||
      NON_LAW_MODIFIER.test(tail) ||
      startsWithGazettePrefix(tail) ||
      isOrdinalsOnly(tail) ||
      /^\d+[a-zA-Z]{0,2}\)?$/.test(tail) ||
      /^[a-zäöüß]{1,2}\)?$/.test(tail);
    if (tailContinuesProvision) return { standaloneLaw: false, state: 'closed_provision' };
    if (lastBreakKind === 'joiner' && entersTrailingVersion(trimmed.slice(0, lastBreakIdx))) {
      return { standaloneLaw: false, state: 'closed_provision' };
    }
    // A comma or title joiner inside an opening section-first title ("§ 1 Abfallgebührengesetz,
    // Tiroler", "§ 1 ... Niederösterreich und Oberösterreich") continues that law's own title.
    if (
      INITIAL_PROVISION.test(trimmed) &&
      lastBreakKind !== 'ivm' &&
      !hasProvisionAfterLawOutsideParens(trimmed.slice(0, lastBreakIdx))
    ) {
      const sf = sectionFirstLaw(trimmed);
      return {
        standaloneLaw: sf?.kind === 'own_law' && isStandaloneLawHead(sf.law),
        state: 'section_first',
      };
    }
    if (LAW_START.test(tail) && LATIN_LETTER.test(tail)) {
      return { standaloneLaw: false, state: 'unfinished' };
    }
  }

  return { standaloneLaw: false, state: 'closed_provision' };
}

/**
 * The first norm of an entry joining full norms with ". ", the rest as `others` — each later
 * norm as written, or each of its comma-joined provisions as its own cite. A part ends at a
 * separator once it names a §/Artikel number and a law in either order, so a "." inside a law's
 * name stays in it ("Bgld. Kinder- und JugendhilfeG 2013 §5", "§ 26 Stmk. BauG iVm § 42 AVG");
 * an entry whose last part names none is no chain ("EO §85 Abs2 2. Satz"). A "." inside balanced
 * parentheses (`withinParenTest`), inside or between sub-provisions (`withinProvisionTest`),
 * before a word joiner or version clause, or inside a protected prefix (`withinProtectedChainSpanTest`)
 * is never a separator. Section-first parts split only when the next interval opens a complete norm.
 */
function parseChain(s: string, article?: string): NormParse | null {
  let subSpans: ReturnType<typeof subProvisionSpans> | undefined;
  let withinProvision: ((dot: number, next: number) => boolean) | undefined;
  let withinParen: ((index: number) => boolean) | undefined;
  let withinProtected: ((dot: number) => boolean) | undefined;
  const seps: { readonly end: number; readonly index: number }[] = [];
  for (const separator of s.matchAll(NORM_SEPARATOR)) {
    subSpans ??= subProvisionSpans(s);
    withinProvision ??= withinProvisionTest(s, subSpans);
    withinParen ??= withinParenTest(s);
    withinProtected ??= withinProtectedChainSpanTest(s, subSpans);
    const dot = separator.index;
    const next = dot + separator[0].length;
    if (withinProvision(dot, next) || withinParen(dot) || withinProtected(dot)) continue;
    // Leave numeric § continuations to provisionSegments, and comma-led ordinal laws intact.
    let beforeOrdinal = dot;
    while (beforeOrdinal > 0 && /\d/.test(s.charAt(beforeOrdinal - 1))) beforeOrdinal--;
    if (
      beforeOrdinal < dot &&
      (s.charAt(next) === '§' || s.charAt(skipTrailingSpaces(s, beforeOrdinal) - 1) === ',')
    ) {
      continue;
    }
    WORD_JOINER_FOLLOWED_BY_SPACE_AT.lastIndex = next;
    if (WORD_JOINER_FOLLOWED_BY_SPACE_AT.test(s)) continue;
    AFTER_COMMA_VERSION_AT.lastIndex = next;
    if (AFTER_COMMA_VERSION_AT.test(s)) continue;
    seps.push({ index: dot, end: next });
  }
  if (seps.length === 0) return null;

  const intervalCount = seps.length + 1;
  const intervals: string[] = new Array<string>(intervalCount);
  for (let i = 0; i < intervalCount; i++) {
    const from = i === 0 ? 0 : (seps[i - 1]?.end ?? 0);
    const to = i < seps.length ? (seps[i]?.index ?? s.length) : s.length;
    intervals[i] = s.slice(from, to);
  }

  const suffixHasNorm = new Uint8Array(intervalCount);
  for (let i = intervalCount - 1; i >= 0; i--) {
    if (i + 1 < intervalCount && suffixHasNorm[i + 1] === 1) {
      suffixHasNorm[i] = 1;
      continue;
    }
    const iv = intervals[i] ?? '';
    const hasNorm =
      hasProvisionAfterLawOutsideParens(iv) ||
      sectionFirstLaw(iv) !== undefined ||
      (INITIAL_PROVISION.test(iv.trimStart()) &&
        i + 1 < intervalCount &&
        LATIN_LETTER.test(intervals[i + 1] ?? ''));
    if (hasNorm) {
      suffixHasNorm[i] = 1;
    }
  }

  let first: string | undefined;
  const rest: string[] = [];
  let start = 0;
  let part: ChainPartProgress = { standaloneLaw: false, state: 'none' };
  for (let k = 0; k < seps.length; k++) {
    const sep = seps[k];
    if (sep === undefined) continue;
    part = advanceChainPartState(intervals[k] ?? '', part);
    let canSplit = false;
    if (part.state === 'closed_provision') {
      canSplit = suffixHasNorm[k + 1] === 1;
    } else if (part.state === 'section_first') {
      const nextIv = intervals[k + 1] ?? '';
      const nextTrimmed = nextIv.trim();
      const nextSlice =
        /^\d+$/.test(nextTrimmed) && k + 2 < intervalCount
          ? `${nextTrimmed}. ${intervals[k + 2] ?? ''}`
          : nextIv;
      const nextStartsSection =
        sectionFirstLaw(nextSlice) !== undefined ||
        (SECTION_LEAD.test(nextSlice.trimStart()) &&
          k + 2 < intervalCount &&
          LATIN_LETTER.test(intervals[k + 2] ?? ''));
      canSplit = nextStartsSection || opensLawFirstNorm(nextSlice, part.standaloneLaw, true);
    }
    if (!canSplit) continue;
    const partText = s.slice(start, sep.index).trimEnd();
    if (first === undefined) first = partText;
    else rest.push(partText);
    start = sep.end;
    part = { standaloneLaw: false, state: 'none' };
  }

  if (first === undefined) return null;
  rest.push(s.slice(start));
  const head = parseJoined(first, article) ?? parseSingle(first);
  if (head === null) return null;
  return { ...head, others: [...(head.others ?? []), ...rest.flatMap(partCites)] };
}

/** The cites one later part of a ". "-joined entry names: each comma-joined provision, or itself. */
function partCites(part: string): string[] {
  const joined = parseJoinedParts(part);
  return joined === null ? [part] : [joined.first, ...(joined.head.others ?? [])];
}

/**
 * The sub-provisions leading a section-first rest ("Abs. 1 Z. 2 DSG", "(1) lit. a B-VG",
 * "Abs 1 fünfter Fall SMG"), so the law after them is the abbreviation. Each token needs
 * whitespace after it (or an attached parenthesized Absatz), never punctuation, which is no law.
 * Disjoint branches keep repeated sub-provisions strictly linear.
 */
const LEADING_SUB_REFS = new RegExp(
  String.raw`^(?:${WORD_SUB_PROVISION_TOKEN}(?:\s+|(?=\(\d))|${PAREN_ABSATZ}(?:\s+|(?=\()))+`,
);
/**
 * What follows a section-first number before the rest (sub-provisions and the law): whitespace,
 * or attached parenthesized Absätze and then whitespace ("Art 6(1) B-VG"). "§179(1). ZPO §275"
 * is no section-first cite of a law named ". ZPO".
 */
const SECTION_FIRST_GAP = String.raw`(?:\s+|(?=(?:${PAREN_ABSATZ})+\s))`;
/** A section-first § or Artikel cite: the number, then the rest. */
const SECTION_FIRST_PARAGRAPH = new RegExp(
  String.raw`(?<!§)§+\s*(${SECTION_FIRST_NUMBER})${SECTION_FIRST_GAP}(\S.*)$`,
);
const SECTION_FIRST_ARTIKEL = new RegExp(
  String.raw`(?<![A-Za-zÄÖÜäöüß])${ARTIKEL}\s*(${SECTION_FIRST_NUMBER}|${ROMAN_ARTIKEL_NUMBER})${SECTION_FIRST_GAP}(\S.*)$`,
);

/** Strip leading sub-provisions, a definite article, and any trailing gazette or version clause. */
function stripSectionFirstLaw(rest: string): {
  readonly gazetteRef?: string;
  readonly law: string;
} {
  return stripLawTail(dropLeadingArticle(rest.replace(LEADING_SUB_REFS, '').trim()));
}

/**
 * One norm citation, in either order, or a bare abbreviation — its law read without the version
 * it is cited in ("§ 254 ABGB idF 2. ErwSchG", "ABGB idF BGBl 1970/342": the ABGB).
 */
function parseSingle(s: string): NormParse | null {
  const abbreviationFirst = parseAbbreviationFirst(s);
  if (abbreviationFirst !== null) return abbreviationFirst;

  const paragraph = SECTION_FIRST_PARAGRAPH.exec(s);
  if (paragraph) {
    const [, section, rest] = paragraph;
    if (section !== undefined && rest !== undefined) {
      const { gazetteRef, law } = stripSectionFirstLaw(rest);
      if (!law) return null;
      return withCitedVersion(
        {
          abbreviation: law,
          section: section.replace(/\s+/g, ''),
          sectionType: 'Paragraph',
          ...(gazetteRef !== undefined && { gazetteRef }),
        },
        s,
      );
    }
  }
  const artikel = SECTION_FIRST_ARTIKEL.exec(s);
  if (artikel) {
    const [, section, rest] = artikel;
    if (section !== undefined && rest !== undefined) {
      const { gazetteRef, law } = stripSectionFirstLaw(rest);
      if (!law) return null;
      return withCitedVersion(
        {
          abbreviation: law,
          section: normalizeArticleNumber(section),
          sectionType: 'Artikel',
          ...(gazetteRef !== undefined && { gazetteRef }),
        },
        s,
      );
    }
  }
  const recitalAfter = RECITAL_AFTER.exec(s);
  if (recitalAfter?.[1] !== undefined && recitalAfter[2] !== undefined) {
    return { abbreviation: recitalAfter[1], recital: recitalAfter[2] };
  }
  const recitalFirst = RECITAL_FIRST.exec(s);
  if (recitalFirst?.[1] !== undefined && recitalFirst[2] !== undefined) {
    return { abbreviation: dropLeadingArticle(recitalFirst[2].trim()), recital: recitalFirst[1] };
  }
  /*
   * A §/Artikel number no shape above read ("… idF 2009 Art2.2.1"), or an Artikel of the amending
   * act the clause names, is not dropped with the clause. Provision-free spelled-out "in der
   * Fassung" without a gazette stays intact as part of the law's title.
   */
  const law = NORM_EXPLICIT.test(s) || citesAmendingActArtikel(s) ? s : lawOf(s, false);
  return isBareLaw(law) ? withCitedVersion({ abbreviation: law }, s, false) : null;
}

/** Parsed collection-number citation (VfSlg / VwSlg). */
interface CollectionParse {
  readonly court: Extract<RisCourtCode, 'vfgh' | 'vwgh'>;
  /** The `Sammlungsnummer` value sent upstream — court-specific, see `parseCollection`. */
  readonly filter: string;
  readonly label: 'VfSlg' | 'VwSlg';
  /** The number as cited, thousands dot preserved — display only, never the filter. */
  readonly number: string;
  /**
   * Part letter as cited, uppercased (VwSlg only). Absent when the citation carried none,
   * which is what leaves the filter's wildcard spanning both VwGH series.
   */
  readonly partLetter?: string;
  /**
   * The year after the slash, digits as cited ("2012", "10"). Never sent: it is checked against
   * the hits the filter returns (`hitsOfCitedYear`). Absent when the citation carried none.
   */
  readonly year?: string;
}

/**
 * Parse a VfSlg/VwSlg collection citation into the number as cited and the `Sammlungsnummer`
 * value that court actually matches. The two courts store the field differently: VfGH (and
 * UVS) hold the bare number and match it dotted or undotted, while VwGH holds the full
 * labelled undotted cite — `VwSlg 18000 A/2010` — where a bare `18000` and a dotted
 * `VwSlg 18.000 A/2010` both match nothing.
 *
 * The VwGH filter is therefore the label plus the undotted number, closed with a
 * space-anchored trailing wildcard so a citation carrying neither the year nor the part
 * letter still resolves. The space is what bounds it: `VwSlg 1800*` bleeds into the whole
 * `VwSlg 1800N …` decade (52 hits), `VwSlg 1800 *` matches the one cite. A cited part letter
 * is kept and wildcarded in place, since the A (administrative) and F (finance) series reuse
 * numbers — `VwSlg 8000 *` spans both, `VwSlg 8000 A*` picks one. A citation that cited no
 * part letter therefore carries `partLetter: undefined`, and the route checks what its
 * wildcard actually matched before calling the citation resolved.
 *
 * The year stays out of the filter: VfGH stores none, and VwGH labels some old decisions with
 * another year than they were decided in ("VwSlg 6843 A/1964", decided 1966), so a filter
 * carrying either year would lose a decision that resolves under the other.
 */
function parseCollection(input: string): CollectionParse | null {
  const m = /^\s*(vf|vw)slg\b\s*(.*)$/i.exec(input);
  if (!m) return null;
  const [, prefix, rest] = m;
  if (prefix === undefined || rest === undefined) return null;
  const numMatch = /(\d[\d.]*\d|\d)\s*([A-Za-z])?\s*(?:\/\s*(\d+))?/.exec(rest);
  const number = numMatch?.[1];
  if (number === undefined) return null;
  const year = numMatch?.[3];
  if (prefix.toLowerCase() === 'vf') {
    return {
      court: 'vfgh',
      filter: number,
      label: 'VfSlg',
      number,
      ...(year !== undefined && { year }),
    };
  }
  const partLetter = numMatch?.[2]?.toUpperCase();
  const undotted = number.replace(/\./g, '');
  return {
    court: 'vwgh',
    filter: `VwSlg ${undotted} ${partLetter ?? ''}*`,
    label: 'VwSlg',
    number,
    ...(partLetter !== undefined && { partLetter }),
    ...(year !== undefined && { year }),
  };
}

/** A federal or imperial gazette as cited — RIS files several of them in one application. */
type GazetteSeries = 'BGBl' | 'GBlÖ' | 'RGBl' | 'StGBl';

/** How each series is written in a citation. */
const SERIES_LABEL: Readonly<Record<GazetteSeries, string>> = {
  BGBl: 'BGBl.',
  GBlÖ: 'GBlÖ',
  RGBl: 'RGBl.',
  StGBl: 'StGBl.',
};

/**
 * How a hit's promulgation opens, per series: BgblPdf's Fundstelle with the cite prefix
 * ("StGBl. Nr. 1/1945"), BgblAlt's Kundmachungsorgan with the gazette title
 * ("Staatsgesetzblatt für die Republik Österreich").
 */
const SERIES_BY_PREFIX: readonly (readonly [string, GazetteSeries])[] = [
  ['StGBl.', 'StGBl'],
  ['Staatsgesetzblatt', 'StGBl'],
  ['BGBl.', 'BGBl'],
  ['Bundesgesetzblatt', 'BGBl'],
  ['RGBl.', 'RGBl'],
  ['Reichsgesetzblatt', 'RGBl'],
  // The older title some volumes carry: "Reichs-Gesetz-Blatt für das Kaiserthum Österreich" (1868).
  ['Reichs-Gesetz-Blatt', 'RGBl'],
  ['Gesetzblatt für das Land Österreich', 'GBlÖ'],
];

/** The series a federal gazette hit belongs to, or `undefined` when it records none. */
function hitSeries({ metadata }: RisHit): GazetteSeries | undefined {
  if (metadata.controller !== 'Bundesrecht') return;
  const { promulgation } = metadata;
  if (promulgation === undefined) return;
  return SERIES_BY_PREFIX.find(([prefix]) => promulgation.startsWith(prefix))?.[1];
}

/** Parsed gazette citation, already routed to its era tier / state application. */
interface GazetteParse {
  readonly application: GazetteApplication;
  /**
   * The Bundesland's pre-e-Recht series, when it has one. Set only on a state route that got
   * its state hint. `Lgbl` is probed after a zero-hit LgblAuth resolution; `LgblNO` is named
   * in guidance instead, since it carries no number param.
   */
  readonly legacyApplication?: Extract<GazetteApplication, 'Lgbl' | 'LgblNO'>;
  /** True when a state gazette (LGBl.) was given without the state hint needed to resolve it. */
  readonly needsState: boolean;
  readonly number: string;
  /** The state hint a state organ's own Bundesland overrode, when the two disagree. */
  readonly overriddenStateHint?: RisStateCode;
  readonly part?: 'part1' | 'part2' | 'part3';
  /** The cited federal or imperial gazette; absent on a state (LGBl.) citation. */
  readonly series?: GazetteSeries;
  /**
   * The Bundesland a state route searches: the one its organ names ("LGBlNÖ"), else the state
   * hint. Absent on a federal route, which never takes a state.
   */
  readonly state?: RisStateCode;
}

/** Bundesländer RIS carries in the historical non-authentic Lgbl gazette. */
const LGBL_STATES = new Set<RisStateCode>(
  RIS_STATES.filter((state) => state.inLgbl).map((state) => state.code),
);

/**
 * The Bundesland's pre-e-Recht gazette series, or `undefined` when it has none. Each state
 * switched to the authentic LgblAuth on its own date — Kärnten, Steiermark and Tirol in 2014,
 * the other four Lgbl states in 2015 — and the two series are chronologically disjoint at that
 * boundary, so the switch is probed rather than hardcoded per state. Only `Lgbl` is probeable
 * by number: Niederösterreich's LgblNO indexes its systematic collection by Gliederungszahl
 * and has no `Lgblnummer` (upstream ignores one silently; the request builder rejects it
 * locally), and Wien is carried in neither legacy series.
 */
function legacyStateSeries(state: RisStateCode): GazetteParse['legacyApplication'] {
  if (state === 'niederoesterreich') return 'LgblNO';
  return LGBL_STATES.has(state) ? 'Lgbl' : undefined;
}

/** True for a four-digit year from 1848 on — the start of the oldest gazette RIS holds. */
function isGazetteYear(digits: string): boolean {
  return digits.length === 4 && Number.parseInt(digits, 10) >= 1848;
}

/**
 * Year-before-"Nr." gazette form ("1916 Nr. 427", "1916, Nr. 427", "1999 nr 165"): four-digit
 * year followed by a comma or whitespace, "Nr" (optional dot), and the issue number. The
 * lookbehind starts matching only at the head of a digit run so long digit runs stay linear.
 */
const YEAR_BEFORE_NR = /(?<!\d)(\d{4})(?:,\s*|\s+)Nr(?:\.\s*|\s+)(\d+)(?!\d)/gi;
/** One whitespace character, used after ASCII space/tab fast-pathing. */
const WHITESPACE_CHAR = /\s/;

/** True when `char` is any Unicode whitespace character (fast-pathing ASCII space and tab). */
function isWhitespaceChar(char: string): boolean {
  return char === ' ' || char === '\t' || WHITESPACE_CHAR.test(char);
}

/** Nearest non-whitespace character before `index` (step `-1`) or from `index` onward (`+1`). */
function nearestNonSpace(s: string, index: number, step: -1 | 1): string | undefined {
  for (let i = index; i >= 0 && i < s.length; i += step) {
    const ch = s[i];
    if (ch !== undefined && !isWhitespaceChar(ch)) return ch;
  }
  return undefined;
}

/**
 * Rewrite year-before-"Nr." gazette forms ("RGBl. 1916 Nr. 427", "BGBl. I 1999 Nr. 165") into
 * slash pairs ("427/1916", "165/1999") for years 1848 through the current year in Austria,
 * skipping any match whose nearest non-space character before or after is "/" so slash cites
 * ("BGBl. Nr. 267/1967, Nr. 17/2026", "BGBl. 1999 Nr. 165/1999") stay untouched. Runs in linear
 * time: each match advances past its year or full span and whitespace scans are disjoint.
 */
function rewriteYearBeforeNr(s: string): string {
  YEAR_BEFORE_NR.lastIndex = 0;
  let match = YEAR_BEFORE_NR.exec(s);
  if (match === null) return s;
  const currentYear = Number(todayInAustria().slice(0, 4));
  const parts: string[] = [];
  let cursor = 0;
  while (match !== null) {
    const [full, yearText, numberText] = match;
    const start = match.index;
    const end = start + full.length;
    const year = Number.parseInt(yearText ?? '', 10);
    if (
      yearText !== undefined &&
      numberText !== undefined &&
      isGazetteYear(yearText) &&
      year <= currentYear &&
      nearestNonSpace(s, start - 1, -1) !== '/' &&
      nearestNonSpace(s, end, 1) !== '/'
    ) {
      parts.push(s.slice(cursor, start), `${numberText}/${yearText}`);
      cursor = end;
    } else {
      YEAR_BEFORE_NR.lastIndex = start + 4;
    }
    match = YEAR_BEFORE_NR.exec(s);
  }
  if (cursor === 0) return s;
  parts.push(s.slice(cursor));
  return parts.join('');
}

/**
 * Read the number and year from the first "A/B" pair, number-first ("Nr. 24/2018") or
 * year-first ("BGBl I 2018/24", the order commentaries cite in). B stays the year when it is a
 * four-digit year from 1848 on; otherwise a four-digit A from 1848 to the current year in
 * Austria is the year. B is checked first because pre-1997 numbers ran past 999 — "BGBl. Nr.
 * 1005/1994" is number 1005, not a year. A year-first A past the current year names no year:
 * Niederösterreich's systematic "LGBl. 8240/2-0" is a Gliederungszahl, not number 2 of 8240.
 * The lookbehind starts the match only at the head of a digit run, which keeps the scan linear
 * over a long run of digits.
 */
function readGazetteNumber(s: string): { number: string; year: number } | null {
  const pair = FIRST_NUMBER_PAIR.exec(s);
  const [, a, b] = pair ?? [];
  if (a === undefined || b === undefined) return null;
  if (isGazetteYear(b)) return { number: `${a}/${b}`, year: Number.parseInt(b, 10) };
  const year = Number.parseInt(a, 10);
  if (isGazetteYear(a) && year <= Number(todayInAustria().slice(0, 4))) {
    return { number: `${b}/${a}`, year };
  }
  return null;
}

/**
 * The federal or imperial gazette a citation names by its prefix, or `undefined` for none.
 * "BGBI", a capital I for the l, is the BGBl. as RIS itself sometimes misspells it.
 */
function citedSeries(s: string): GazetteSeries | undefined {
  if (/\bStGBl\b/i.test(s)) return 'StGBl';
  if (/\bRGBl\b/i.test(s)) return 'RGBl';
  if (/\bGBl[ÖO]/i.test(s)) return 'GBlÖ';
  return /\bBGB[lI]\b/i.test(s) ? 'BGBl' : undefined;
}

/** Every number/year pair, the shape `readGazetteNumber` reads one of. */
const NUMBER_PAIRS = /(?<!\d)(\d+)\s*\/\s*(\d+)/g;
/** A gazette prefix inside a word — "dRGBl." is an organ, though it opens in lowercase. */
const ORGAN_IN_WORD = /BGB[lI]|RGBl|StGBl|LGBl|GBl[ÖO]/i;
/** What a linking phrase opens with that is not part of it — a comma, a stray slash. */
const LEADING_NON_LETTERS = /^[^\p{L}]+/u;

/**
 * True for a word linking two cites ("zuletzt geändert durch", "aufgehoben durch", "idF"): one
 * opening in lowercase that holds no gazette prefix, or one of punctuation only. A gazette's
 * organ and number words ("BGBl.", "I", "Nr.", "VBl. Tirol") open in uppercase.
 */
function isLinkingWord(word: string): boolean {
  return (/^\p{Ll}/u.test(word) && !ORGAN_IN_WORD.test(word)) || !/[\p{L}\p{N}]/u.test(word);
}

/**
 * Where the cite whose number pair starts at `to` begins, after `from` (the end of the cite
 * before it): `start` is the earliest word of the run of non-linking words right before the
 * pair — with none, the cite is its pair alone — `linkStart` the earliest word of the run of
 * linking words before that, and `wordBefore` the word before those linking words.
 */
function citeBounds(
  s: string,
  from: number,
  to: number,
): { linkStart: number; start: number; wordBefore?: string } {
  const words = [...s.slice(from, to).matchAll(/\S+/g)];
  let i = words.length - 1;
  let start = to;
  for (; i >= 0; i--) {
    const word = words[i];
    if (word === undefined || isLinkingWord(word[0])) break;
    start = from + word.index;
  }
  let linkStart = start;
  for (; i >= 0; i--) {
    const word = words[i];
    if (word === undefined || !isLinkingWord(word[0])) break;
    linkStart = from + word.index;
  }
  const wordBefore = words[i]?.[0];
  return { linkStart, start, ...(wordBefore !== undefined && { wordBefore }) };
}

/** A later cite as named: as written, the words linking it in parentheses when there are any. */
function namedCite(cite: string, linking: string): string {
  const words = linking.replace(LEADING_NON_LETTERS, '').trimEnd();
  return words === '' ? cite.trim() : `${cite.trim()} (${words})`;
}

/**
 * A gazette string split into its cites. A consolidated record's promulgation joins two
 * ("BGBl. Nr. 267/1967 zuletzt geändert durch BGBl. I Nr. 17/2026"), and a commentary cite names
 * the version read ("BGBl II 278/2021 idF BGBl II 394/2021"). The first cite is the text through
 * the first number/year pair; each later one runs from its organ through its pair, named as
 * written with the words linking it in parentheses, as RIS writes them rather than matched
 * against a list: "BGBl. I Nr. 17/2026 (zuletzt geändert durch)". A first cite carrying a number
 * but no pair — Niederösterreich's systematic "LGBl. 6075-1 zuletzt geändert durch LGBl. Nr.
 * 4/2020" — is the gazette text before the first pair's linking words, so that pair stays a later
 * cite; a gazette title the words merely run through ("LGBl. für Wien Nr. 5/2020") ends in no
 * number and stays one cite. Each pair's words are read once, so the split stays linear in the
 * citation's length.
 */
function splitGazetteCites(s: string): { first: string; others: string[] } | undefined {
  let first: string | undefined;
  const others: string[] = [];
  let previousEnd = 0;
  for (const pair of s.matchAll(NUMBER_PAIRS)) {
    const end = pair.index + pair[0].length;
    const { linkStart, start, wordBefore } = citeBounds(s, previousEnd, pair.index);
    if (first !== undefined) {
      others.push(namedCite(s.slice(start, end), s.slice(previousEnd, start)));
    } else {
      const lead = s.slice(0, linkStart).trim();
      if (linkStart < start && /^\d/.test(wordBefore ?? '') && namesGazette(lead)) {
        first = lead;
        others.push(namedCite(s.slice(start, end), s.slice(linkStart, start)));
      } else {
        first = s.slice(0, end);
      }
    }
    previousEnd = end;
  }
  return first === undefined ? undefined : { first, others };
}

/** True when a citation names a gazette this lookup reads, by its prefix. */
function namesGazette(s: string): boolean {
  return /\bLGBl\b/i.test(s) || STATE_ORGAN.test(s) || citedSeries(s) !== undefined;
}

/**
 * Route one gazette cite to the owning application: federal BGBl. by year (BgblAuth 2004+,
 * BgblPdf 1945–2003, BgblAlt before 1945), the StGBl. by year too — RIS files the 1918–1920
 * Staatsgesetzblatt in BgblAlt and the 1945 one in BgblPdf, beside the BGBl. — RGBl./GBlÖ to
 * BgblAlt, and LGBl. to the state Landesgesetzblatt (LgblAuth) when a state hint is present —
 * carrying that state's legacy series alongside, since a pre-switch citation lives there. An
 * organ naming its Bundesland ("LGBlNÖ") routes to that state, whatever the hint says, and keeps
 * a hint naming another so the answer can say it was not applied. `null`
 * when the cite names no gazette or carries no number and year.
 */
function routeGazette(cite: string, stateHint: RisStateCode | undefined): GazetteParse | null {
  const suffix = STATE_ORGAN.exec(cite)?.[1];
  const organState =
    suffix === undefined ? undefined : STATE_BY_ORGAN_SUFFIX.get(suffix.toLowerCase());
  const isState = organState !== undefined || /\bLGBl\b/i.test(cite);
  const series = isState ? undefined : citedSeries(cite);
  if (!isState && series === undefined) return null;

  const numYear = readGazetteNumber(cite);
  if (!numYear) return null;
  const { number, year } = numYear;

  let part: GazetteParse['part'];
  const partMatch = /\bBGB[lI]\.?\s*(I{1,3})\b/i.exec(cite);
  if (partMatch?.[1] !== undefined) {
    const romanLength = partMatch[1].length;
    part = romanLength === 1 ? 'part1' : romanLength === 2 ? 'part2' : 'part3';
  }

  if (isState) {
    const state = organState ?? stateHint;
    const legacy = state === undefined ? undefined : legacyStateSeries(state);
    return {
      application: 'LgblAuth',
      needsState: state === undefined,
      number,
      ...(legacy !== undefined && { legacyApplication: legacy }),
      ...(state !== undefined && { state }),
      ...(organState !== undefined &&
        stateHint !== undefined &&
        stateHint !== organState && { overriddenStateHint: stateHint }),
    };
  }
  if (series === 'RGBl' || series === 'GBlÖ' || (series === 'StGBl' && year < 1945)) {
    return { application: 'BgblAlt', needsState: false, number, series };
  }
  if (series === 'StGBl') {
    return { application: 'BgblPdf', needsState: false, number, series };
  }
  const application: GazetteApplication =
    year >= 2004 ? 'BgblAuth' : year >= 1945 ? 'BgblPdf' : 'BgblAlt';
  // Parts exist only from 1997 and never on the metadata-only imperial tier.
  return {
    application,
    needsState: false,
    number,
    series: 'BGBl',
    ...(part !== undefined && application !== 'BgblAlt' && { part }),
  };
}

/**
 * A gazette string as read: its first cite routed, or why it was not, with the later cites it
 * names either way. `unread` is a first cite in a gazette this lookup does not read
 * ("ABl.Nr. 52/2006 zuletzt geändert durch BGBl. I Nr. 14/2019"), which no later cite stands in
 * for (#82, #86); `unreadable` is a gazette string with no number and year to search by.
 */
type GazetteReading =
  | { readonly others: readonly string[]; readonly parsed: GazetteParse; readonly status: 'parsed' }
  | { readonly cite: string; readonly others: readonly string[]; readonly status: 'unread' }
  | { readonly others: readonly string[]; readonly status: 'unreadable' };

/**
 * Read a gazette citation by its first cite alone — prefix, part, number, and state — so a
 * later cite's part or series never filters the first one's search and a later cite never
 * resolves in its place. A string naming no gazette at all stays unreadable, as it was.
 */
function parseGazette(input: string, stateHint: RisStateCode | undefined): GazetteReading {
  const s = rewriteYearBeforeNr(input.trim());
  const cites = splitGazetteCites(s);
  const others = cites?.others ?? [];
  if (cites === undefined || !namesGazette(s)) return { others, status: 'unreadable' };
  if (!namesGazette(cites.first)) return { cite: cites.first, others, status: 'unread' };
  const parsed = routeGazette(cites.first, stateHint);
  return parsed === null ? { others, status: 'unreadable' } : { others, parsed, status: 'parsed' };
}

/**
 * Geschäftszahl formats per court, first match wins. Order is load-bearing where shapes nest:
 * the LVwG rows run before VfGH because Burgenland's "E 301/18/2026.019/006" opens like a VfGH
 * number, BVwG's "G13 2337298-1" needs its register number to keep VfGH's "G13/2025" out, and
 * VwGH's "Fr 2026/04/0013" runs before VfGH, whose row would claim its "Fr 2026/04" head. VfGH
 * stores its numbers without a space ("G13/2025", "WIII1/2026") and is cited with one. BVwG is
 * also cited with a hyphen after the chamber ("W213-2337298-1"), older VwGH numbers carry
 * a two-digit year ("83/16/0049"), and a Justiz check letter is printed in either case
 * ("6Ob236/23H"), which RIS matches as the lowercase one it stores.
 */
const CASE_COURT_PATTERNS: readonly [RegExp, readonly RisCourtCode[]][] = [
  [/\bUPTS\b/i, ['upts']],
  [/^(?:K?LVwG[-\s]|VGW-|405-)/i, ['lvwg']],
  [/^[A-Z] [A-Z0-9]{3}\/\d{2}\/\d{4}\./, ['lvwg']],
  [/^B-GBK\b|^GBK\s+\S*\d/i, ['gbk']],
  [/^DSB-D\d|-(?:DSB|DSK|DVR)\//i, ['dsk']],
  [/\bPVA[BK]\b/i, ['pvak']],
  [/^VKS-/i, ['verg']],
  [/^[WGLI]\d{2,4}(?:\s+|-)\d+-\d+/i, ['bvwg']],
  [/^[A-Za-z]{0,3}\s?(?:\d{2}){1,2}\/\d{2}\/\d{4}\b/, ['vwgh']],
  [/^\d{4}-\d\.\d{3}\.\d{3}\b/, ['dsk', 'dok']],
  [/^[A-Za-z]{1,4}\s?\d+\/\d{2,4}\b/, ['vfgh']],
  [/^\d{1,2}\s?[A-Za-zÄÖÜ]{1,4}\s?\d+\/\d{2}[a-zA-Z]?\b/, ['justiz']],
];

/**
 * Match a Geschäftszahl to its owning court(s) by format. Returns up to two candidate courts
 * (probed in order); the shared DSB/Dok "YYYY-0.NNN.NNN" shape yields both. An empty result
 * means the format wasn't recognized — the caller falls back to `found: false`. Historical
 * courts' formats are not detected; they need the court hint.
 */
function matchCaseCourts(input: string): RisCourtCode[] {
  const s = input.trim();
  for (const [re, courts] of CASE_COURT_PATTERNS) {
    if (re.test(s)) return [...courts];
  }
  return [];
}

/**
 * A leading court name as practitioners cite it ("VfGH G 13/2025", "OGH 6 Ob 236/23h"). LVwG is
 * deliberately absent: Steiermark's own numbers begin "LVwG " ("LVwG 47.14-2930/2026-8"), so
 * stripping it would destroy the number — format detection finds those instead.
 */
const COURT_PREFIX = /^(vfgh|vwgh|ogh|bvwg|dsb)\s+/i;
const COURT_BY_PREFIX: Readonly<Record<string, RisCourtCode>> = {
  bvwg: 'bvwg',
  dsb: 'dsk',
  ogh: 'justiz',
  vfgh: 'vfgh',
  vwgh: 'vwgh',
};

/**
 * Digits joined by "/" or "-", which every Geschäftszahl a court prefix can name carries — and
 * a law named after a court ("VwGH Gesetz", "VfGH Art 140 B-VG") does not.
 */
const CASE_NUMBER_SHAPE = /\d\s*[/-]\s*\d/;

/** Split a court-prefixed case number into its court and the number RIS stores. */
function stripCourtPrefix(input: string): { caseNumber: string; court: RisCourtCode } | null {
  const m = COURT_PREFIX.exec(input);
  const court = m?.[1] === undefined ? undefined : COURT_BY_PREFIX[m[1].toLowerCase()];
  if (m === null || court === undefined) return null;
  return { caseNumber: input.slice(m[0].length), court };
}

/**
 * The Geschäftszahl as `court` stores it. BVwG stores a space after the chamber
 * ("W213 2337298-1"), and its search matches nothing for the hyphenated cite form.
 */
function storedCaseNumber(court: RisCourtCode, caseNumber: string): string {
  return court === 'bvwg' ? caseNumber.replace(/^([WGLI]\d{2,4})-(?=\d+-\d)/i, '$1 ') : caseNumber;
}

/**
 * ECLI court segments RIS carries, mapped to the application holding that court's decisions.
 * Justiz segments are a court type plus its number (OGH0002, OLG0009, LG00003, BG00320); LVwG
 * segments append the state (LVWGNI). The historical bodies carry no ECLI in RIS.
 */
const ECLI_COURTS: readonly [RegExp, RisCourtCode][] = [
  [/^VFGH$/, 'vfgh'],
  [/^VWGH$/, 'vwgh'],
  [/^(?:OGH|OLG|LG|BG)\d{4,5}$/, 'justiz'],
  [/^BVWG$/, 'bvwg'],
  [/^LVWG[A-Z]{2}$/, 'lvwg'],
  [/^DSB$/, 'dsk'],
  // The Parlamentarisches Datenschutzkomitee, whose decisions RIS files in Dsk.
  [/^PDK$/, 'dsk'],
  [/^PVAB$/, 'pvak'],
];

/** An ECLI as read: malformed, foreign, or Austrian with its court segment mapped or not. */
type EcliParse =
  | { readonly status: 'malformed' }
  | { readonly status: 'foreign' }
  | { readonly court?: RisCourtCode; readonly segment: string; readonly status: 'austrian' };

/**
 * Read an ECLI — `ECLI:<country>:<court>:<year>:<identifier>` — or return `null` when the
 * citation is not one. Split on colons rather than matched with one pattern, so no shape of
 * caller text can make it backtrack.
 */
function parseEcli(input: string): EcliParse | null {
  if (!/^ECLI(?::|$)/i.test(input)) return null;
  const parts = input.split(':');
  const [, country, segment, year, identifier] = parts;
  if (
    parts.length !== 5 ||
    country === undefined ||
    segment === undefined ||
    identifier === undefined ||
    country === '' ||
    segment === '' ||
    identifier === '' ||
    !/^\d{4}$/.test(year ?? '')
  ) {
    return { status: 'malformed' };
  }
  if (country.toUpperCase() !== 'AT') return { status: 'foreign' };
  const upper = segment.toUpperCase();
  const court = ECLI_COURTS.find(([re]) => re.test(upper))?.[1];
  return { segment, status: 'austrian', ...(court !== undefined && { court }) };
}

/**
 * A Justiz Rechtssatz number as cited: "RS0022961", "RIS-Justiz RS0022961", "RS0022961 [T3, T7]".
 * RS numbers the OGH's headnotes; the OLGs and LGs number theirs with an R plus their own one- or
 * two-letter code (RW OLG Wien, RLI LG Linz, RWZ LG für ZRS Wien), always seven digits. Anchored
 * at both ends, so no other citation shape reads as one.
 */
const RECHTSSATZ_NUMBER =
  /^(?:RIS-Justiz\s+)?(R[A-Z]{1,2}\d{7})(?:\s*(\[\s*T\d+(?:\s*,\s*T\d+)*\s*\]))?$/i;

/**
 * A Rechtssatz-number citation as read: the number RIS files it under (uppercased), and the
 * bracket of T numbers after it as cited. A T number counts a Beisatz — an addition a later
 * decision made — inside the same Rechtssatz document (RS0022961's T3 came with 7 Ob 58/70), so
 * the bracket names no document of its own and is never searched.
 */
interface RechtssatzParse {
  readonly beisatz?: string;
  readonly number: string;
}

function parseRechtssatzNumber(input: string): RechtssatzParse | null {
  const m = RECHTSSATZ_NUMBER.exec(input);
  if (m?.[1] === undefined) return null;
  return { number: m[1].toUpperCase(), ...(m[2] !== undefined && { beisatz: m[2] }) };
}

/**
 * What a citer writes after a VwGH Geschäftszahl, ending the cite, after an optional comma: a
 * Rechtssatz ordinal (group 1) — "RS 3", "RS3", "RS. 3", "Rechtssatz 3", any case — or a
 * paragraph number of the decision text (group 2) — "Rz 31", "Rn 99", "RZ16", "Rz 15 bis 16".
 * VwGH numbers a decision's Rechtssätze 1, 2, 3 (`Vwgh.Rechtssatznummer`), two digits at most,
 * as the document number's suffix carries them. The keyword follows the number's last digit, a
 * comma, or whitespace after a non-space, so a match never starts inside a whitespace run and a
 * long run is scanned once rather than once per position.
 */
const VWGH_TAIL =
  /(?<=\S)(?:\s*,\s*|\s+|(?<=\d))(?:(?:RS\.?\s?|Rechtssatz\s+)(\d{1,2})|(R[zn]\.?\s?\d+(?:\s+bis\s+\d+)?))$/i;

/** A VwGH cite read as its Geschäftszahl and what follows it. */
type VwghTail =
  | { readonly caseNumber: string; readonly kind: 'ordinal'; readonly ordinal: string }
  | { readonly caseNumber: string; readonly kind: 'paragraph'; readonly paragraph: string };

/** Split a VwGH cite at a trailing Rechtssatz ordinal or paragraph number; undefined without one. */
function readVwghTail(cite: string): VwghTail | undefined {
  const m = VWGH_TAIL.exec(cite);
  if (m === null) return;
  const [, ordinal, paragraph] = m;
  const caseNumber = cite.slice(0, m.index);
  if (ordinal !== undefined) return { caseNumber, kind: 'ordinal', ordinal };
  return paragraph === undefined ? undefined : { caseNumber, kind: 'paragraph', paragraph };
}

/**
 * German month names (Austrian `Jänner`/`Feber` and ASCII `Jaenner`/`Maerz` included) mapped to
 * their two-digit ISO month, keyed lowercase.
 */
const GERMAN_MONTHS: ReadonlyMap<string, string> = new Map([
  ['jänner', '01'],
  ['jaenner', '01'],
  ['januar', '01'],
  ['feber', '02'],
  ['februar', '02'],
  ['märz', '03'],
  ['maerz', '03'],
  ['april', '04'],
  ['mai', '05'],
  ['juni', '06'],
  ['juli', '07'],
  ['august', '08'],
  ['september', '09'],
  ['oktober', '10'],
  ['november', '11'],
  ['dezember', '12'],
]);

const NUMERIC_DATE_WORD = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/;
const FOUR_DIGIT_YEAR = /^\d{4}$/;
const DOTTED_NUMBER = /^(\d{1,2})\.$/;
const COMPACT_DAY_MONTH = /^(\d{1,2})\.([A-Za-zÄÖÜäöüß]+)$/;

/** Skip whitespace leftwards from `end`, returning the index after the previous non-space char. */
function skipTrailingSpaces(text: string, end: number): number {
  let i = end;
  while (i > 0 && isWhitespaceChar(text.charAt(i - 1))) i--;
  return i;
}

/** Read one whitespace-delimited token ending at or before `end`, walking right-to-left. */
function readTrailingWord(
  text: string,
  end: number,
): { readonly end: number; readonly start: number; readonly word: string } | undefined {
  const wordEnd = skipTrailingSpaces(text, end);
  if (wordEnd === 0) return;
  let start = wordEnd;
  while (start > 0 && !isWhitespaceChar(text.charAt(start - 1))) start--;
  return { end: wordEnd, start, word: text.slice(start, wordEnd) };
}

/** Read a dotted 1–2 digit token (`"19."`, `"12."`) ending at or before `end`. */
function readTrailingDottedNumber(
  text: string,
  end: number,
): { readonly digits: string; readonly start: number; readonly word: string } | undefined {
  const tok = readTrailingWord(text, end);
  const match = tok === undefined || tok.word.length > 3 ? null : DOTTED_NUMBER.exec(tok.word);
  return tok !== undefined && match?.[1] !== undefined
    ? { digits: match[1], start: tok.start, word: tok.word }
    : undefined;
}

interface TrailingDate {
  readonly citedDate: string;
  readonly dateStart: number;
  readonly day: string;
  readonly month: string;
  readonly year: string;
}

/** Read a trailing German or numeric decision date right-to-left; undefined if none ends `cite`. */
function readTrailingDate(cite: string): TrailingDate | undefined {
  const last = readTrailingWord(cite, cite.length);
  if (last === undefined || last.word.length > 10) return;

  const numeric = NUMERIC_DATE_WORD.exec(last.word);
  if (numeric?.[1] !== undefined && numeric[2] !== undefined && numeric[3] !== undefined) {
    return {
      citedDate: last.word,
      dateStart: last.start,
      day: numeric[1],
      month: numeric[2],
      year: numeric[3],
    };
  }

  if (last.word.length !== 4 || !FOUR_DIGIT_YEAR.test(last.word)) return;
  const year = last.word;
  const prev = readTrailingWord(cite, last.start);
  if (prev === undefined || prev.word.length > 12) return;

  const namedMonth = GERMAN_MONTHS.get(prev.word.toLowerCase());
  if (namedMonth !== undefined) {
    const dayTok = readTrailingDottedNumber(cite, prev.start);
    if (dayTok === undefined) return;
    return {
      citedDate: `${dayTok.word} ${prev.word} ${year}`,
      dateStart: dayTok.start,
      day: dayTok.digits,
      month: namedMonth,
      year,
    };
  }

  const compact = COMPACT_DAY_MONTH.exec(prev.word);
  const compactMonth =
    compact?.[2] === undefined ? undefined : GERMAN_MONTHS.get(compact[2].toLowerCase());
  if (compact?.[1] !== undefined && compactMonth !== undefined) {
    return {
      citedDate: `${prev.word} ${year}`,
      dateStart: prev.start,
      day: compact[1],
      month: compactMonth,
      year,
    };
  }

  const monthMatch = prev.word.length <= 3 ? DOTTED_NUMBER.exec(prev.word) : null;
  if (monthMatch?.[1] === undefined) return;
  const dayTok = readTrailingDottedNumber(cite, prev.start);
  if (dayTok === undefined) return;
  return {
    citedDate: `${dayTok.word} ${prev.word} ${year}`,
    dateStart: dayTok.start,
    day: dayTok.digits,
    month: monthMatch[1],
    year,
  };
}

/** Read a date only in an explicit citation position. Parentheses can also hold sheet numbers. */
function readCaseDate(cite: string, prefixed: boolean) {
  const leading = prefixed
    ? /^(?:vom\s+)?(\d{1,2}\.\s*(?:\d{1,2}\.|[a-zäöü]{3,12}\s)\s*\d{4})(?:,\s*|\s+)/i.exec(cite)
    : null;
  const paren = cite.endsWith(')') ? cite.lastIndexOf('(') : -1;
  const text = leading?.[1] ?? (paren >= 0 ? cite.slice(paren + 1, -1).trim() : cite);
  const parsed = readTrailingDate(text);
  if (!parsed) return;
  let caseNumber: string;
  if (leading) caseNumber = withoutCaseLabel(cite.slice(leading[0].length));
  else if (paren >= 0) {
    if (parsed.dateStart !== 0) return;
    caseNumber = cite.slice(0, paren).trimEnd();
  } else {
    const word = readTrailingWord(cite, parsed.dateStart);
    if (word?.word.toLowerCase() !== 'vom') return;
    caseNumber = cite.slice(0, word.start).trimEnd();
  }
  if (!/\d/.test(caseNumber)) return;
  const date = `${parsed.year}-${parsed.month.padStart(2, '0')}-${parsed.day.padStart(2, '0')}`;
  return { caseNumber, date, citedDate: parsed.citedDate };
}

/** A Justiz headnote's own date can belong to a later decision on the same point. */
function datesForNumber(hit: RisHit, page: CaseNumberPage): string[] {
  const md = hit.metadata;
  if (md.controller !== 'Judikatur' && md.controller !== 'Sonstige') return [];
  if (
    md.controller === 'Judikatur' &&
    md.decisionDocumentType === 'Rechtssatz' &&
    (page.court === 'justiz' || page.court === 'vfgh' || page.court === 'verg')
  ) {
    return (md.decisions ?? []).flatMap((d) =>
      d.caseNumber &&
      d.decisionDate &&
      page.match({ ...hit, metadata: { ...md, caseNumbers: [d.caseNumber] } })
        ? [d.decisionDate]
        : [],
    );
  }
  return md.decisionDate ? [md.decisionDate] : [];
}

/** VwGH decision kind marker in a headnote cite: E (Erkenntnis) or B (Beschluss). */
type VwghDecisionKind = 'B' | 'E';

/**
 * A VwGH cite read at its trailing `E|B [VS] <date>` marker (#118): the bare Geschäftszahl, the
 * cited decision kind (`E`/`B`), and either the validated ISO date (`YYYY-MM-DD`) or the
 * impossible calendar date as cited (`31. Februar 2007`, `29.02.2007`).
 */
type VwghDecisionDate =
  | {
      readonly caseNumber: string;
      readonly date: string;
      readonly kind: VwghDecisionKind;
      readonly status: 'valid';
    }
  | {
      readonly caseNumber: string;
      readonly citedDate: string;
      readonly status: 'invalid_date';
    };

/**
 * Split a VwGH cite (after `readVwghTail` has stripped any trailing RS ordinal or Rz/Rn
 * paragraph) at its trailing `E|B [VS] <date>` marker. Parses right-to-left in linear time with
 * no regex backtracking: `<d>. <Monat> <yyyy>` (all 12 German months, Austrian and ASCII
 * spellings included), compact `<d>.<Monat> <yyyy>`, or numeric `<d>.<m>.<yyyy>` (and spaced
 * `<d>. <m>. <yyyy>`). Undefined when no `E|B [VS] <date>` suffix ends the cite or no
 * Geschäftszahl precedes it.
 */
function readVwghDecisionDate(cite: string): VwghDecisionDate | undefined {
  const parsedDate = readTrailingDate(cite);
  if (parsedDate === undefined) return;

  const beforeDate = readTrailingWord(cite, parsedDate.dateStart);
  if (beforeDate === undefined || beforeDate.word.length > 2) return;
  const kindTok =
    beforeDate.word.toUpperCase() === 'VS' ? readTrailingWord(cite, beforeDate.start) : beforeDate;
  if (kindTok === undefined || kindTok.word.length !== 1) return;
  const kindUpper = kindTok.word.toUpperCase();
  if (kindUpper !== 'E' && kindUpper !== 'B') return;
  const kind: VwghDecisionKind = kindUpper;

  let caseEnd = skipTrailingSpaces(cite, kindTok.start);
  if (caseEnd > 0 && cite.charAt(caseEnd - 1) === ',') {
    caseEnd = skipTrailingSpaces(cite, caseEnd - 1);
  }
  if (caseEnd === 0) return;
  const caseNumber = cite.slice(0, caseEnd);

  const iso = `${parsedDate.year}-${parsedDate.month.padStart(2, '0')}-${parsedDate.day.padStart(2, '0')}`;
  if (!isRealCalendarDate(iso)) {
    return { caseNumber, citedDate: parsedDate.citedDate, status: 'invalid_date' };
  }
  return { caseNumber, date: iso, kind, status: 'valid' };
}

/**
 * True when a VwGH hit's `decisionKind` (`Entscheidungsart`) does not contradict the cited `E`
 * (Erkenntnis / ErkenntnisVS) or `B` (Beschluss / BeschlussVS) marker. An absent `decisionKind`
 * does not contradict either.
 */
function matchesVwghKind(cited: VwghDecisionKind, actual: string | undefined): boolean {
  if (actual === undefined) return true;
  const normalized = actual.toLowerCase();
  return cited === 'E'
    ? normalized === 'erkenntnis' || normalized === 'erkenntnisvs'
    : normalized === 'beschluss' || normalized === 'beschlussvs';
}

/** Human-readable name for a cited VwGH decision kind marker. */
function vwghKindName(kind: VwghDecisionKind): string {
  return kind === 'E' ? 'Erkenntnis' : 'Beschluss';
}

/**
 * Distinct `(decisionDate, decisionKind)` descriptions across VwGH hits, in hit order. When hits
 * on the same date include one carrying `decisionKind` and one omitting it, the untagged entry is
 * suppressed so one decision is never listed twice.
 */
function distinctVwghDecisions(hits: readonly RisHit[]): string[] {
  const kindsByDate = new Map<string, Set<string>>();
  for (const { metadata } of hits) {
    if (metadata.controller !== 'Judikatur' || metadata.decisionDate === undefined) continue;
    let kinds = kindsByDate.get(metadata.decisionDate);
    if (kinds === undefined) {
      kinds = new Set<string>();
      kindsByDate.set(metadata.decisionDate, kinds);
    }
    if (metadata.decisionKind !== undefined) kinds.add(metadata.decisionKind);
  }
  const descriptions: string[] = [];
  for (const [date, kinds] of kindsByDate) {
    if (kinds.size === 0) {
      descriptions.push(date);
    } else {
      for (const kind of kinds) descriptions.push(`${kind} on ${date}`);
    }
  }
  return descriptions;
}

/** Distinct `decisionKind` values across date-matched VwGH hits, in hit order. */
function distinctVwghKinds(hits: readonly RisHit[]): string[] {
  const kinds = new Set<string>();
  for (const { metadata } of hits) {
    if (metadata.controller === 'Judikatur' && metadata.decisionKind !== undefined) {
      kinds.add(metadata.decisionKind);
    }
  }
  return [...kinds];
}

/* ------------------------------------------------------------------------------------ */
/* Candidate ranking — which hit on the page the citation names                          */
/* ------------------------------------------------------------------------------------ */

/**
 * Hits requested per routed norm or case-number search. The ranking can only pick from the
 * page RIS returns, and RIS sorts neither route by relevance to the cite: a bare abbreviation
 * lists titles alphabetically (the Unternehmensgesetzbuch sits behind 12 "UGB-…" Verordnung
 * sections), and a Geschäftszahl lists newest first, so Rechtssätze that later decisions
 * extended outrank the decision text (2Ob1/09z: 78 matches, the text at 57 — measured
 * 2026-10-17). A filtered search costs the same at 20 or 100 when it matches few documents
 * (6Ob236/23h, 6 matches: 0.82 s either way); the 78-match page took 3.0 s against 1.9 s.
 */
const RANKED_PAGE_SIZE = 100;

/** Pick the lowest-ranked hit; RIS order breaks ties, so an all-equal page keeps its first. */
function pickRanked(hits: readonly RisHit[], rank: (hit: RisHit) => number): RisHit | undefined {
  let best: RisHit | undefined;
  let bestRank = Number.POSITIVE_INFINITY;
  for (const hit of hits) {
    const value = rank(hit);
    if (value < bestRank) {
      best = hit;
      bestRank = value;
    }
  }
  return best;
}

/**
 * How a label fits the cited section: `exact` when it is the cite — with nothing in front ("§ 1"),
 * or with the Artikel the cite gives ("Art. 2 § 1") — `prefixed` when it only ends in the section,
 * `lettered` when it adds a letter to it ("§ 2a", with which RIS answers § 2 too), `other` for any
 * other label or none. A citation without a section fits every label.
 */
function sectionFit(
  label: string | undefined,
  parsed: NormParse,
): 'exact' | 'lettered' | 'other' | 'prefixed' {
  if (parsed.section === undefined) return 'exact';
  if (label === undefined) return 'other';
  const compact = label.replace(/\s+/g, '').toLowerCase();
  const section = parsed.section.toLowerCase();
  const artikel = ['art.', 'art', 'artikel'];
  const markers = parsed.sectionType === 'Artikel' ? artikel : ['§'];
  const cited = markers.map((marker) => `${marker}${section}`);
  const article = parsed.article?.toLowerCase();
  const whole =
    article === undefined ? cited : artikel.map((marker) => `${marker}${article}§${section}`);
  if (whole.includes(compact)) return 'exact';
  if (cited.some((section) => compact.endsWith(section))) return 'prefixed';
  const unlettered = compact.replace(/[a-z]{1,2}$/, '');
  return unlettered !== compact && cited.some((section) => unlettered.endsWith(section))
    ? 'lettered'
    : 'other';
}

/**
 * A norm search's page, read for the cited provision (#144). `Titel` matches anywhere in a title
 * and a section filter also finds the lettered sections behind it, so a federal hit can be another
 * law ("PassG-DV" for "PassG") or another section ("§ 62a" for "§ 62"): those are never returned.
 * A hit whose record leaves it open is a candidate, since most are right ("EmRegV-OW" for
 * "EmRegV"), and so is every hit of state law, which files a law under a prefix or a title the
 * cite omits ("Stmk. BauG").
 */
interface NormPage {
  /** The hits that may be the cited provision, in RIS order. */
  readonly candidates: readonly RisHit[];
  /** Whether RIS holds the cited law, though not the section: no other title can find it. */
  readonly lawFound: boolean;
  /** What each law that is not the cited one is filed under, once each. */
  readonly otherLaws: readonly string[];
  /** The other sections, each with its law ("ApoG § 62a"), once each. */
  readonly otherSections: readonly string[];
  /** The sentence a page cut short adds; empty when every match was read. */
  readonly unread: string;
}

/** Evaluate `lawNameStanding` across both sides of a cited law pair so `other-act` filtering stays active. */
function pairedStanding(
  pair: LawPair,
  cited: string,
  metadata: { abbreviation?: string | undefined; shortTitle?: string | undefined },
): LawNameStanding {
  const abbrStanding = lawNameStanding(pair.abbreviation, metadata);
  const titleStanding = lawNameStanding(pair.title, metadata);
  if (abbrStanding === 'other-act' || titleStanding === 'other-act') return 'other-act';
  if (lawNameStanding(cited, metadata) === 'whole') return 'whole';
  if (abbrStanding === 'whole' && titleStanding === 'whole') return 'whole';
  return 'open';
}

/** Compare the returned provisions with the cited law and section. */
function readNormPage(
  page: RisSearchResult,
  parsed: NormParse,
  pair?: LawPair,
  state?: RisStateCode,
): NormPage {
  const candidates: RisHit[] = [];
  const otherLaws = new Set<string>();
  const otherSections = new Set<string>();
  let lawFound = false;
  const inScope = pair !== undefined ? consolidatedScope(state) : undefined;
  for (const hit of page.hits) {
    const { metadata } = hit;
    if (inScope !== undefined && !inScope(hit)) continue;
    if (metadata.controller !== 'Bundesrecht') {
      if (
        pair !== undefined &&
        (!matchesProvision(hit, parsed) || !pairCompatible(pair, metadata, state))
      ) {
        continue;
      }
      candidates.push(hit);
      continue;
    }
    const standing =
      pair !== undefined
        ? pairedStanding(pair, parsed.abbreviation, metadata)
        : lawNameStanding(parsed.abbreviation, metadata);
    if (standing === 'other-act') otherLaws.add(filedAs(hit));
    else if (sectionFit(metadata.sectionLabel, parsed) === 'lettered') {
      otherSections.add(`${filedAs(hit)} ${metadata.sectionLabel}`);
      lawFound ||=
        standing === 'whole' || (pair !== undefined && pairCompatible(pair, metadata, state));
    } else if (
      pair === undefined ||
      (matchesProvision(hit, parsed) && pairCompatible(pair, metadata, state))
    ) {
      candidates.push(hit);
    }
  }
  return {
    candidates,
    lawFound,
    otherLaws: [...otherLaws],
    otherSections: [...otherSections],
    unread: unreadMatchesPhrase(page),
  };
}

/** Only a complete candidate set can establish a unique law or provision. */
function completePage(page: RisSearchResult): boolean {
  return page.page === 1 && page.total === page.hits.length;
}

/** Check the returned jurisdiction as well as the requested one. */
function consolidatedScope(code: RisStateCode | undefined) {
  const state = RIS_STATES.find((candidate) => candidate.code === code);
  return (
    hit: RisHit,
  ): hit is RisHit & {
    metadata: Extract<RisHit['metadata'], { controller: 'Bundesrecht' | 'Landesrecht' }>;
  } =>
    state === undefined
      ? hit.metadata.controller === 'Bundesrecht'
      : hit.metadata.controller === 'Landesrecht' && hit.metadata.state === state.name;
}

/** A § may sit inside an Artikel. When the cite supplies the Artikel it must match too. */
function matchesProvision(hit: RisHit, target: NormParse): boolean {
  const fit = sectionFit(sectionLabelOf(hit), target);
  return fit === 'exact' || (target.article === undefined && fit === 'prefixed');
}

/** Compare the generic head noun with RIS Typ. Unclassified codes and Novelle stay unknown. */
function actFamily(name: string) {
  const word = name.trim().toLowerCase().replace(/\.$/, '');
  if (/^(?:[bl]?vg|(?:bundes|landes)?verfassungsgesetz(?:es)?)$/.test(word))
    return 'constitutional';
  if (/^(?:[bl]?g|(?:bundes|landes)?gesetz(?:es)?)$/.test(word)) return 'statute';
  if (/^(?:v|vo|verordnung)$/.test(word)) return 'ordinance';
  if (/^(?:k(?: \(geltungsbereich\)|u|dm)?|kundmachung)$/.test(word)) return 'notice';
  if (/^beschl(?:uss|uß)(?:es)?$/.test(word)) return 'decision';
  if (
    /^(?:(?:staats)?vertrag(?:es|s)?|(?:ü|ue)bereinkommen(?:s)?|abkommen(?:s)?)$/.test(word) ||
    /^vertrag\s*[-–]/.test(word)
  )
    return 'treaty';
  if (/^vereinbarung\b/.test(word)) return 'agreement';
  return;
}

/** The generic word has already been parsed, including any optional enactment date. */
function actWord(name: string): string {
  GENERIC_ACT_KIND_WORD_AT.lastIndex = 0;
  return GENERIC_ACT_KIND_WORD_AT.exec(name)?.[0] ?? name;
}

/**
 * A gazette filter also matches amendments, and the same number can belong to several
 * gazettes or promulgate more than one law. A single hit on a partial page proves nothing.
 * Check the edition on the original record, including the state and the cited BGBl. part.
 */
function provisionByPublication(
  page: RisSearchResult,
  norm: NormParse,
  gazette: GazetteParse,
  asOf: string,
): { hit: RisHit; typeNote: string } | string {
  if (!completePage(page)) return 'RIS returned an incomplete set of candidates.';
  const inScope = consolidatedScope(gazette.state);
  const word = actWord(norm.abbreviation);
  const family = actFamily(word);
  if (gazette.state ? /^(?:bundes|b(?:v)?g\.?$)/i.test(word) : /^(?:landes|lg\.?$)/i.test(word)) {
    return `The cited act "${word}" conflicts with the gazette's jurisdiction.`;
  }
  let conflict: string | undefined;
  let match: { hit: RisHit; typeNote: string } | undefined;
  for (const hit of page.hits) {
    if (!inScope(hit)) continue;
    const m = hit.metadata;
    if (!m.sectionLabel || !m.originalGazette || !m.inForceFrom) {
      return 'RIS omitted information needed to distinguish the candidates.';
    }
    if (!matchesProvision(hit, norm)) continue;
    if (m.inForceFrom > asOf || (m.inForceUntil !== undefined && m.inForceUntil < asOf)) continue;
    const original = routeGazette(m.originalGazette, gazette.state);
    if (
      !original ||
      original.series !== gazette.series ||
      original.state !== gazette.state ||
      original.number !== gazette.number ||
      (gazette.part !== undefined && original.part !== gazette.part)
    )
      continue;
    const filed = actFamily(m.normType ?? '');
    if (
      family &&
      filed &&
      family !== filed &&
      !(family === 'statute' && filed === 'constitutional')
    ) {
      conflict = `The cited act "${word}" conflicts with the RIS act type "${m.normType}".`;
      continue;
    }
    if (match !== undefined) return 'Several provisions match the original publication.';
    match = { hit, typeNote: family && filed ? '' : ' The cited act type could not be verified.' };
  }
  return match ?? conflict ?? 'No exact match to the original publication was confirmed.';
}

function spacedFNote(section: string): string {
  return ` No match for § ${section}, so the spaced f was read as “and following”.`;
}

type LawPairOutcome =
  | { readonly fallbackPage: RisSearchResult }
  | { readonly canRetryTitle?: boolean; readonly guidance: string }
  | {
      readonly hit: RisHit;
      readonly note: string;
      readonly page: RisSearchResult;
      readonly query: LegislationSearchParams;
    };

function pairedEuGuidance(pair: LawPair, target: NormParse, asOf: string): string | undefined {
  const eu = euActOf(pair.abbreviation);
  if (!eu) return undefined;
  return `Could not verify "${target.abbreviation}" in force on ${asOf}. No exact provision matched both names. If "${pair.abbreviation}" refers to ${eu.act ?? 'an EU act'}, RIS does not consolidate it. Check EUR-Lex at https://eur-lex.europa.eu/${eu.celex ? `legal-content/DE/TXT/?uri=CELEX:${eu.celex}` : ''}.`;
}

/**
 * RIS indexes some long titles only on § 0. Keep the pair intact there, then use the
 * confirmed law ID for the provision. Neither the abbreviation nor the publication alone
 * distinguishes the EMRK from its protocols, and the same law can carry transitional articles.
 * When a provision search returns hits with no exact pair, hand the page back to `resolveNorm`
 * so pair-guarded ranking, `other-act` filtering, and `filedAsPhrase` notes apply.
 */
async function resolveLawPair(
  pair: LawPair,
  target: NormParse,
  params: LegislationSearchParams,
  signal: AbortSignal,
  search: (query: LegislationSearchParams) => Promise<RisSearchResult | null>,
): Promise<LawPairOutcome> {
  const inScope = consolidatedScope(params.state);
  const eu = euActOf(pair.abbreviation);
  const retry = eu
    ? `If "${pair.abbreviation}" refers to ${eu.act ?? 'an EU act'}, RIS does not consolidate it. Check EUR-Lex at https://eur-lex.europa.eu/${eu.celex ? `legal-content/DE/TXT/?uri=CELEX:${eu.celex}` : ''}.`
    : `Check ris_search_legislation with title: ${JSON.stringify(target.abbreviation)}, section_from: "0", section_to: "0", in_force_as_of: "${params.inForceAsOf}"${params.state ? `, scope: ${params.state}` : ''}.`;
  const unclear = (reason: string) => ({
    guidance: `Could not verify "${target.abbreviation}" in force on ${params.inForceAsOf}. ${reason} ${retry}`,
  });
  const partial = (page: RisSearchResult) =>
    unclear(`RIS returned an incomplete page (${page.hits.length} of ${page.total} matches).`);
  const headingQuery: LegislationSearchParams = {
    ...params,
    sectionFrom: '0',
    sectionTo: '0',
    sectionType: 'Paragraph',
  };
  const bare = target.section === undefined;
  const first = await search(bare ? headingQuery : params);
  if (!first) return { guidance: rejectedFilter('legislation') };
  if (!completePage(first)) return partial(first);
  if (!bare && first.total > 0) {
    const direct = first.hits.filter(
      (hit) =>
        inScope(hit) &&
        matchesLawPair(pair, hit.metadata, params.state) &&
        matchesProvision(hit, target),
    );
    if (direct.length === 1 && direct[0])
      return { hit: direct[0], page: first, query: params, note: '' };
    if (!direct.length) return { fallbackPage: first };
  }
  let step = 'The § 0 search';
  try {
    const headings = bare ? first : await search(headingQuery);
    if (!headings) return { guidance: rejectedFilter('§ 0') };
    if (!bare && !completePage(headings)) return partial(headings);
    const matches = headings.hits
      .filter(inScope)
      .filter(
        (hit) =>
          /^§\s*0$/.test(hit.metadata.sectionLabel ?? '') &&
          matchesLawPair(pair, hit.metadata, params.state),
      );
    const [heading] = matches;
    if (!heading || matches.length !== 1 || !heading.metadata.lawId) {
      return {
        ...unclear('§ 0 did not confirm a single law ID for both names.'),
        canRetryTitle: !bare && matches.length === 0 && eu === undefined,
      };
    }
    if (bare) return { hit: heading, page: headings, query: headingQuery, note: '' };
    const { lawId, originalGazette } = heading.metadata;
    const { title, ...filters } = params;
    let query: LegislationSearchParams = { ...filters, lawId };
    step = `The search by law_id "${lawId}"`;
    // A complete literal page already has the alternatives. Only their identity needed § 0.
    let page = first.total > 0 ? first : await search(query);
    if (!page) return { guidance: rejectedFilter('law_id') };
    if (!completePage(page)) return partial(page);
    let provision = target;
    let interpretation = '';
    let articleFallbackRan = false;
    if (page.total === 0 && target.spacedF && target.section) {
      const section = target.section.slice(0, -1);
      provision = { ...target, section };
      query = { ...query, sectionFrom: section, sectionTo: section };
      step = `The fallback search for § ${section} by law_id "${lawId}"`;
      page = await search(query);
      if (!page) return { guidance: rejectedFilter('law_id') };
      if (!completePage(page)) return partial(page);
      interpretation = spacedFNote(target.section);
    } else if (page.total === 0 && target.article && target.sectionType === 'Paragraph') {
      const { article, ...rest } = target;
      provision = { ...rest, section: article, sectionType: 'Artikel' };
      query = { ...query, sectionFrom: article, sectionTo: article, sectionType: 'Artikel' };
      step = `The fallback search for Art ${article} by law_id "${lawId}"`;
      page = await search(query);
      if (!page) return { guidance: rejectedFilter('Artikel') };
      if (!completePage(page)) return partial(page);
      articleFallbackRan = true;
      if (
        page.hits
          .filter(inScope)
          .some((hit) => hit.metadata.lawId === lawId && hit.metadata.sectionLabel?.includes('§'))
      )
        return unclear(
          `Art ${article} contains numbered sections. No match for § ${target.section} was confirmed.`,
        );
      interpretation = ` No match for § ${target.section}, so § ${target.section} was read as paragraph ${target.section} of Art ${article}.`;
    }
    const candidates = page.hits
      .filter(inScope)
      .filter((hit) => hit.metadata.lawId === lawId && matchesProvision(hit, provision));
    if (candidates.length === 0 && page !== first) {
      const sameLawLettered = page.hits
        .filter(inScope)
        .filter(
          (hit) =>
            hit.metadata.lawId === lawId &&
            sectionFit(hit.metadata.sectionLabel, provision) === 'lettered',
        );
      if (page.total === 0 || sameLawLettered.length > 0) {
        const scope = params.state !== undefined ? `, scope: '${params.state}'` : '';
        const matchedOthers = otherMatches(
          [],
          new Set(sameLawLettered.map((hit) => `${filedAs(hit)} ${hit.metadata.sectionLabel}`)),
        );
        const matchedClauseText =
          matchedOthers === undefined
            ? ''
            : ` RIS matched ${matchedOthers}, not the provision cited.`;
        if (articleFallbackRan && target.article !== undefined && target.section !== undefined) {
          const fallbackOutcome =
            sameLawLettered.length > 0 ? 'which matched no exact Artikel' : 'which matched nothing';
          return {
            guidance: `No document for ${target.abbreviation} Art ${target.article} § ${target.section} (law_id: "${lawId}") in force on ${params.inForceAsOf}.${matchedClauseText} Also searched Art ${target.article} (section_type: 'Artikel'), ${fallbackOutcome} — if the provision existed at another time, retry ris_search_legislation with law_id: '${lawId}', section_from/to: '${target.section}', section_type: 'Paragraph'${scope}, include_all_versions: true (or section_from/to: '${target.article}', section_type: 'Artikel').`,
          };
        }
        const label =
          provision.article !== undefined
            ? `Art ${provision.article} ${sectionMarker(provision.sectionType)} ${provision.section}`
            : `${sectionMarker(provision.sectionType)} ${provision.section}`;
        return {
          guidance: `No document for ${target.abbreviation} ${label} (law_id: "${lawId}") in force on ${params.inForceAsOf}.${matchedClauseText}${interpretation} If the provision existed at another time, retry ris_search_legislation with law_id: '${lawId}', section_from/to: '${provision.section}', section_type: '${provision.sectionType ?? 'Paragraph'}'${scope}, include_all_versions: true.`,
        };
      }
    }
    const duplicate = candidates.length > 1;
    if (duplicate && candidates.some((hit) => !hit.metadata.originalGazette))
      return unclear('The original publication is missing from a duplicate provision.');
    const selected = duplicate
      ? candidates.filter(
          (hit) => originalGazette && hit.metadata.originalGazette === originalGazette,
        )
      : candidates;
    if (selected.length !== 1 || !selected[0])
      return unclear(`The search by law_id "${lawId}" did not identify a unique provision.`);
    return {
      hit: selected[0],
      query: page === first ? params : query,
      page,
      note: ` § 0 confirmed "${title}" and its abbreviation${duplicate ? `. Its original publication ${originalGazette} distinguishes the provision` : ''}.${interpretation}`,
    };
  } catch (error) {
    if (!isRisFailure(error, signal)) throw error;
    return unclear(failurePhrase(step, error).trim());
  }
}

/** Consolidated-law `sectionLabel` of a hit, or `undefined` on non-consolidated records. */
function sectionLabelOf({ metadata }: RisHit): string | undefined {
  return metadata.controller === 'Bundesrecht' || metadata.controller === 'Landesrecht'
    ? metadata.sectionLabel
    : undefined;
}

/** True when two consolidated-law hits belong to the same law (`lawId` when present, else `filedAs`). */
function isSameLawHit(candidate: RisHit, picked: RisHit): boolean {
  const lawIdOf = ({ metadata }: RisHit) =>
    metadata.controller === 'Bundesrecht' || metadata.controller === 'Landesrecht'
      ? metadata.lawId
      : undefined;
  const candidateId = lawIdOf(candidate);
  const pickedId = lawIdOf(picked);
  if (pickedId !== undefined && candidateId !== undefined) return candidateId === pickedId;
  return filedAs(candidate) === filedAs(picked);
}

/** What RIS files a consolidated law under: its abbreviation, or its title when it has none. */
function filedAs({ documentNumber, metadata }: RisHit): string {
  if (metadata.controller !== 'Bundesrecht' && metadata.controller !== 'Landesrecht') {
    return documentNumber;
  }
  return (metadata.abbreviation ?? metadata.shortTitle ?? documentNumber).trim();
}

/**
 * Rank a consolidated-law hit against a norm citation: the cited abbreviation (0–1), then the
 * cited abbreviation plus a year — "EStG 1988" for "EStG" (2–3), then, for a cite ending in a
 * year, the cited abbreviation without it, when the hit's short title carries that year —
 * "AlVG" for "AlVG 1977", filed under "Arbeitslosenversicherungsgesetz 1977" (4–5). Each tier
 * puts the exact section label ahead of a prefixed one. The short-title check keeps a cite of a
 * newer law ("TKG 2021") off an older one RIS files under the bare abbreviation, since `Titel`
 * also matches a year outside the law's name; the year is any whitespace-separated word of the
 * short title, since RIS often writes a non-breaking space before it. A hit whose abbreviation
 * is none of these ranks next under the same tiers with spaces for federal hyphens (6–11),
 * then by exact federal short title (12–13), otherwise in RIS order: `Titel` matches anywhere in the
 * title, so the first hits for "UGB" are the UGB-Formblatt-V and the
 * UGB-Schwellenwerte-Verordnung, and a state law's abbreviation can carry a prefix the cite
 * omits ("Stmk. BauG").
 */
function normRank(parsed: NormParse, pair?: LawPair): (hit: RisHit) => number {
  const cited = comparableLawName(pair?.abbreviation ?? parsed.abbreviation);
  const citedTitle = pair !== undefined ? comparableLawName(pair.title) : cited;
  const dated = splitTrailingYear(cited);
  const unranked = 14;
  return ({ metadata }) => {
    if (metadata.controller !== 'Bundesrecht' && metadata.controller !== 'Landesrecht') {
      return unranked;
    }
    const federal = metadata.controller === 'Bundesrecht';
    const section = sectionFit(metadata.sectionLabel, parsed) === 'exact' ? 0 : 1;
    if (metadata.abbreviation !== undefined) {
      const abbreviation = comparableLawName(metadata.abbreviation);
      const undated = splitTrailingYear(abbreviation)?.base;
      const tier = (matches: (a: string, b: string) => boolean) => {
        if (matches(cited, abbreviation)) return 0;
        if (undated !== undefined && matches(cited, undated)) return 1;
        if (
          dated &&
          matches(dated.base, abbreviation) &&
          metadata.shortTitle?.split(/\s+/).includes(dated.year)
        )
          return 2;
        return;
      };
      const literal = tier((a, b) => a === b);
      if (literal !== undefined) return literal * 2 + section;
      if (federal && cited.includes(' ')) {
        const spaced = tier(matchesFederalAbbreviation);
        if (spaced !== undefined) return 6 + spaced * 2 + section;
      }
    }
    return federal && metadata.shortTitle && comparableLawName(metadata.shortTitle) === citedTitle
      ? 12 + section
      : unranked;
  };
}

/**
 * The cite a year cite becomes once its own search matched nothing (#80): the abbreviation
 * without its trailing year ("VwGVG" for "VwGVG 2014"), for a year no later than the in-force
 * date's — a law cited by a later year cannot be the one in force then, and a different law may
 * hold the bare abbreviation (the DSG 1978 for "DSG 2000" as of 1995). Undefined for a cite
 * without a trailing four-digit year.
 */
function yearlessCite(parsed: NormParse, asOf: string): { base: string; year: number } | undefined {
  const split = splitTrailingYear(parsed.abbreviation);
  if (split === undefined) return;
  const year = Number(split.year);
  return year <= Number(asOf.slice(0, 4)) ? { base: split.base.trimEnd(), year } : undefined;
}

/**
 * True when a hit of the yearless search is the cited law: its abbreviation is exactly the cite
 * without the year, and the law's original gazette is no later than the cited year. The cited
 * year may be the promulgation year (GSpG 1989), the year the law took effect (VwGVG 2014,
 * promulgated 2013), or a renaming (ORF-G 2001, promulgated 1984), so no field equals it, but the
 * original gazette never postdates it — while a re-promulgation (AVG 1991 for "AVG 1950") does.
 * The abbreviation plus another year (TKG 2021 for "TKG 2003") and a hit without an original
 * gazette number are never taken.
 */
function isYearlessMatch(hit: RisHit, cite: { base: string; year: number }): boolean {
  const { metadata } = hit;
  if (metadata.controller !== 'Bundesrecht' && metadata.controller !== 'Landesrecht') return false;
  if (metadata.abbreviation === undefined) return false;
  const filed = comparableLawName(metadata.abbreviation);
  const cited = comparableLawName(cite.base);
  const matches =
    metadata.controller === 'Bundesrecht'
      ? matchesFederalAbbreviation(cited, filed)
      : cited === filed;
  if (!matches) return false;
  const original = originalGazetteYear(metadata.originalGazetteNumber);
  return original !== undefined && original <= cite.year;
}

/**
 * The hit of the spelled-out search (#141) that is the cited law and the cited provision, with
 * the name it was read as; undefined when the page holds only other laws or sections. A hit whose
 * year agrees best wins, then the exact section label, then RIS order.
 */
function pickShortLaw(
  hits: readonly RisHit[],
  parsed: NormParse,
  name: ShortLawName,
  asOf: string,
  state: RisStateCode | undefined,
): { readonly hit: RisHit; readonly readAs: string } | undefined {
  let best: { hit: RisHit; rank: number; readAs: string } | undefined;
  for (const hit of hits) {
    const { metadata } = hit;
    if (metadata.controller !== 'Bundesrecht' && metadata.controller !== 'Landesrecht') continue;
    const fit = sectionFit(metadata.sectionLabel, parsed);
    const match =
      fit === 'exact' || fit === 'prefixed'
        ? matchShortLawName(name, metadata, asOf, state)
        : undefined;
    if (match === undefined) continue;
    const rank = match.yearRank * 2 + (fit === 'exact' ? 0 : 1);
    if (best === undefined || rank < best.rank) best = { hit, rank, readAs: match.readAs };
  }
  return best;
}

/**
 * Rank a hit of a collection cite, which its Sammlungsnummer already names: the decision text
 * (0), then a Rechtssatz (1).
 */
function decisionTextRank({ metadata }: RisHit): number {
  return metadata.controller === 'Judikatur' && metadata.decisionDocumentType === 'Text' ? 0 : 1;
}

/**
 * Rank a case-law hit by how it carries a cited Geschäftszahl. A hit that does not carry it is
 * never picked: RIS also returns decisions sharing one word with the cite ("W221", a BVwG
 * chamber), and the whole court for a cite it cannot read.
 */
function caseNumberRank(match: CaseNumberPage['match']): (hit: RisHit) => number {
  return (hit) => match(hit)?.rank ?? Number.POSITIVE_INFINITY;
}

/**
 * Rank a case-law hit against a cited ECLI: the decision text carrying it (0), then a Rechtssatz
 * carrying it (1) — VfGH and LVwG Rechtssätze carry their decision's ECLI. A hit whose own ECLI
 * differs is never picked: a full-text search also matches a decision that quotes the cite. A
 * closing full stop is no difference, since some LVwG, PVAB, and DSB records store one and RIS
 * finds them by the ECLI without it (#147).
 */
function ecliRank(cited: string): (hit: RisHit) => number {
  const comparable = (ecli: string) => dropClosingMarks(ecli).toUpperCase();
  const wanted = comparable(cited);
  return ({ metadata }) => {
    if (
      metadata.controller !== 'Judikatur' ||
      metadata.ecli === undefined ||
      comparable(metadata.ecli) !== wanted
    ) {
      return Number.POSITIVE_INFINITY;
    }
    return metadata.decisionDocumentType === 'Text' ? 0 : 1;
  };
}

/**
 * True when text before the first gazette prefix names BOTH a §/Artikel provision and a
 * non-empty law ("§ 28 Abs. 1 VwGVG", "VwGVG § 28 Abs. 1", "Paragraph 6, DSG", "§ 6 des DSG").
 * Bare provisions ("§ 1", "Art. 1 des"), bare laws ("VwGVG", "2. COVID-19-MaßnahmenV"), and
 * empty text return `false` so their gazette reading stays intact.
 */
function hasProvisionAndLaw(beforeGazette: string): boolean {
  if (!beforeGazette || !NORM_EXPLICIT.test(beforeGazette)) return false;
  const parsed = parseNorm(beforeGazette);
  return (
    parsed !== null &&
    'abbreviation' in parsed &&
    parsed.section !== undefined &&
    !isGenericActKind(parsed.abbreviation)
  );
}

/**
 * Classify a citation by shape (auto mode). Returns `null` when it doesn't classify. A gazette
 * prefix after both a §/Artikel provision and a law name ("§ 28 Abs. 1 VwGVG, BGBl. I Nr.
 * 33/2013") routes to `norm`, dropping the promulgation gazette from the law title. A gazette
 * prefix inside a version clause ("idF", "i.d.F.", "in der [Stamm]Fassung", or "idgF BGBl. …")
 * names the amending act the law is read in, so it makes a gazette citation only when the law
 * before the clause is named by its own gazette number ("2. COVID-19-MaßnahmenV BGBl II 278/2021
 * idF BGBl II 394/2021 §11"), or when the provision cited is a Roman-numbered Artikel of the
 * amending act (`citesAmendingActArtikel`). A cite whose law before the clause is a bare name is
 * that law, as the bare name is. A Rechtssatz number is read first: a court hint would otherwise
 * send it to a Geschäftszahl search, and "RIS-Justiz RS0022961" reads as a bare law title.
 */
function classify(input: string, courtHint: RisCourtCode | undefined): CitationKind | null {
  if (RECHTSSATZ_NUMBER.test(input)) return 'case_number';
  if (parseCollection(input)) return 'collection_number';
  if (parseEcli(input) !== null) return 'case_number';
  if (COURT_PREFIX.test(input) && CASE_NUMBER_SHAPE.test(input)) return 'case_number';
  const hasExplicitProvision = NORM_EXPLICIT.test(input);
  const version = findSpecificVersionClause(input, hasExplicitProvision);
  const law = version === null ? input : input.slice(0, version.index);
  const gazette = GAZETTE_PREFIX.exec(input);
  if (gazette !== null) {
    const beforeGazette = dropLawTailMarks(input.slice(0, gazette.index));
    if (hasProvisionAndLaw(beforeGazette)) return 'norm';
    if (
      version === null ||
      GAZETTE_PREFIX.test(law) ||
      readGazetteNumber(rewriteYearBeforeNr(law)) !== null ||
      citesAmendingActArtikel(input)
    ) {
      return 'gazette';
    }
  }
  if (version !== null && isBareLaw(lawOf(input, hasExplicitProvision))) return 'norm';
  if (hasExplicitProvision) return 'norm';
  // A bare EU act ("RL 2006/123/EG") is a norm, never the VfGH case number its shape resembles.
  if (euActOf(input) !== undefined) return 'norm';
  if (courtHint !== undefined || matchCaseCourts(input).length > 0) return 'case_number';
  if (isBareLaw(lawOf(input.trim(), false))) return 'norm';
  return null;
}

/* ------------------------------------------------------------------------------------ */
/* found: false guidance (verbatim per parse outcome — design.md)                        */
/* ------------------------------------------------------------------------------------ */

function unknownGuidance(input: string): string {
  return `Could not classify '${input}'. Expected forms — norm: '§ 6 DSG' / 'Art 10 B-VG'; gazette: 'BGBl. I Nr. 165/1999' or year-first 'BGBl I 2018/24' (also pre-2004 and RGBl/StGBl forms, and LGBl with a state hint); case number: 'Ro 2026/03/0016', court-prefixed 'VfGH G 13/2025', an ECLI 'ECLI:AT:VFGH:2026:G13.2025', or a Rechtssatz number 'RS0022961'; collection: 'VfSlg 19.632/2012'; an RIS ELI link: 'https://www.ris.bka.gv.at/eli/bgbl/1974/60/P75/NOR12029618'. Formats: ris_list_reference topic citation_formats. Or set kind explicitly; for keyword search use ris_search_legislation / ris_search_case_law.`;
}

type ConsolidatedLink = Extract<DocumentLink, { kind: 'consolidated' }>;
type GazetteLink = Extract<DocumentLink, { kind: 'gazette' }>;

/** An RIS ELI copied without its scheme, read as the https link it is. */
const SCHEMELESS_RIS_ELI = /^(?:www\.|ogd\.)?ris\.bka\.gv\.at\/eli\//i;

/** The citation as the ELI reader takes it: an RIS ELI without its scheme gains `https://`. */
function eliLinkText(citation: string): string {
  const trimmed = citation.trim();
  return SCHEMELESS_RIS_ELI.test(trimmed) ? `https://${trimmed}` : citation;
}

/**
 * An `/eli/` path whose segments spell a gazette cite — series, the part or state where it has
 * one, year, number — followed only by segments that are all digits (a date) or all letters (a
 * language or format), and an optional `/`: a work-level ELI without its date
 * ("/eli/bgbl/II/2026/317"), a federal ELI before 1997, which has no part ("/eli/bgbl/1974/60"),
 * or an older gazette's ("/eli/rgbl/1868/33"). 0.6.1 classified every ELI as the cite its path
 * spells, which answers these right, so one the reader refuses is still classified. A segment
 * mixing letters and digits is a provision's ("/eli/bgbl/i/1999/165/A2P4"), whose cite would
 * name the whole act, so that path stays refused.
 */
const GAZETTE_CITE_ELI =
  /^\/eli\/(?:bgbl(?:\/i{1,3})?|lgbl(?:\/[a-z]{2})?|rgbl|stgbl|gbloe)\/\d{4}\/\d+(?:\/(?:\d+|[a-z]+))*\/?$/i;

/**
 * Read a citation that is an `/eli/` link on an RIS host (#110): the document it names, or the
 * reader's refusal. `null`, leaving the citation to classification, for any other citation and
 * for a refused path that spells a gazette cite ({@link GAZETTE_CITE_ELI}).
 */
function readEliCitation(citation: string): DocumentLink | { error: string } | null {
  const linkText = eliLinkText(citation);
  const path = URL.parse(linkText)?.pathname;
  if (path === undefined || !path.startsWith('/eli/')) return null;
  const read = readDocumentLink(linkText);
  if (read === null || !('error' in read)) return read;
  return GAZETTE_CITE_ELI.test(path) ? null : read;
}

/**
 * Guidance for an `/eli/` link the reader refused — nothing was searched. The reader's reason
 * names the layouts or origins it reads and never echoes the link, so neither does this.
 */
function eliLinkGuidance(error: string): string {
  return `Could not read the ELI link — ${error} Nothing was searched. Pass the eli of a ris_search_legislation or ris_search_gazette record, or cite the document as a provision ('§ 6 DSG') or a gazette number ('BGBl. I Nr. 165/1999').`;
}

/** A rejected filter gives no evidence that the cited document is absent. */
function rejectedFilter(
  filter: string,
  recovery = ' Check the citation against ris_list_reference topic citation_formats or search by keyword.',
): string {
  return `The ${filter} filter was rejected. Whether it matches a document is unknown.${recovery}`;
}

/** Guidance for a consolidated ELI whose document number no version carries. */
function eliNormGuidance({ application, documentNumber }: ConsolidatedLink): string {
  return `No consolidated provision in ${application} carries document number "${documentNumber}", the one the ELI ends in — a search for it across every version found none. Verify the ELI against the eli of a ris_search_legislation record, or resolve the provision by its cite ('§ 6 DSG').`;
}

/** The filters a gazette ELI names, as a note phrase and as the ris_search_gazette inputs. */
function eliGazetteFilters(link: GazetteLink): { phrase: string; recipe: string } {
  const number = JSON.stringify(link.number);
  return link.application === 'BgblAuth'
    ? {
        phrase: `number ${number}, part ${link.part.slice(-1)}`,
        recipe: `number: ${number}, part: ${link.part}`,
      }
    : {
        phrase: `number ${number}, scope: ${link.state}`,
        recipe: `number: ${number}, scope: ${link.state}`,
      };
}

/** Guidance for a gazette ELI whose document number no entry for its number carries. */
function eliGazetteGuidance(link: GazetteLink): string {
  const { phrase, recipe } = eliGazetteFilters(link);
  return `No entry in ${link.application} for ${phrase} carries document number "${link.documentNumber}", the one the ELI names. Verify the ELI against the eli or document_url of a ris_search_gazette record; list the entries for that number with ris_search_gazette ${recipe}.`;
}

/** The ECLI court segments this lookup maps, as listed in guidance. */
const MAPPED_ECLI_SEGMENTS =
  'VFGH, VWGH, OGH/OLG/LG/BG with a court number (Justiz), BVWG, LVWG with a state code (LVWGNI), DSB, PDK, PVAB';

/** Guidance for an ECLI that names no searchable court — nothing was searched. */
function ecliParseGuidance(citation: string, parsed: EcliParse): string {
  if (parsed.status === 'foreign') {
    return `'${citation}' is not an Austrian ECLI — RIS carries Austrian decisions only, so an ECLI resolves here when it starts 'ECLI:AT:'.`;
  }
  if (parsed.status === 'austrian') {
    return `No court this lookup knows uses the ECLI court segment '${parsed.segment}' in '${citation}'. Mapped segments: ${MAPPED_ECLI_SEGMENTS}. Pass court to search that court for the ECLI.`;
  }
  return `Could not read an ECLI from '${citation}'. An Austrian ECLI has five colon-separated parts — 'ECLI:AT:VFGH:2026:G13.2025': country, court, decision year, and the court's own identifier. Formats: ris_list_reference topic citation_formats.`;
}

/** Guidance for an ECLI whose court was searched without a hit carrying it. */
function ecliGuidance(citation: string, court: RisCourtCode): string {
  return `No decision in ${courtApplication(court)} carries ECLI '${citation}' — a full-text search for it found no document with that identifier. Verify the ECLI against the cite, or resolve the decision by its Geschäftszahl with court: ${court}. Keyword fallback: ris_search_case_law court: ${court} with query.`;
}

/** Guidance for a Rechtssatz number no Justiz headnote carries. */
function rechtssatzGuidance(number: string): string {
  return `No Rechtssatz in Justiz carries Rechtssatznummer "${number}" — verify the number against the cite. Keyword fallback, which lists the decisions citing it: ris_search_case_law court: justiz, query: ${JSON.stringify(number)}.`;
}

/**
 * Guidance for a Rechtssatz ordinal the cited VwGH decision does not carry: the ordinals its own
 * Rechtssätze carry, ascending, and the listing of them — or, for a decision RIS holds no
 * Rechtssatz of, that it has none, and the cite that resolves its text.
 */
function ordinalGuidance(
  caseNumber: string,
  ordinal: string,
  ordinals: readonly string[],
  decisionDate?: string,
): string {
  const dated = decisionDate === undefined ? '' : ` (${decisionDate})`;
  if (ordinals.length === 0) {
    return `VwGH decision '${caseNumber}'${dated} has no Rechtssatz in RIS, so there is no RS ${ordinal} to resolve. Verify the Geschäftszahl against the cite, or cite '${caseNumber}' alone for its decision text.`;
  }
  const carried = [...new Set(ordinals)].sort((a, b) => Number(a) - Number(b));
  const dateFilters =
    decisionDate === undefined
      ? ''
      : `, decided_from: ${JSON.stringify(decisionDate)}, decided_to: ${JSON.stringify(decisionDate)}`;
  return `No Rechtssatz RS ${ordinal} in VwGH decision '${caseNumber}'${dated} — its Rechtssätze by rechtssatz_ordinal are ${joinCites(carried.map((n) => `RS ${n}`))}. Verify the ordinal against the cite; list them with ris_search_case_law court: vwgh, case_number: ${JSON.stringify(caseNumber)}${dateFilters}, decision_type: headnote.`;
}

/** Guidance for a VwGH cite carrying an impossible calendar date — decided offline, 0 RIS calls. */
function invalidDecisionDateGuidance(caseNumber: string, citedDate: string): string {
  return `Cannot resolve '${caseNumber}' for ${citedDate} — no such calendar date, so RIS was not queried. Check the day against the month and year, or cite '${caseNumber}' alone to resolve by Geschäftszahl.`;
}

/** Guidance when RIS holds the VwGH Geschäftszahl, but no decision on the cited date. */
function vwghDateMismatchGuidance(
  caseNumber: string,
  citedDate: string,
  actualDecisions: readonly string[],
): string {
  const recipe = `All matches: ris_search_case_law court: vwgh, case_number: ${JSON.stringify(caseNumber)}.`;
  if (actualDecisions.length === 0) {
    return `No decision for '${caseNumber}' on ${citedDate} — RIS holds no decision date on the matched documents for '${caseNumber}', so the cited date could not be verified. Cite '${caseNumber}' alone to resolve by Geschäftszahl. ${recipe}`;
  }
  return `No decision for '${caseNumber}' on ${citedDate} — Geschäftszahl "${caseNumber}" matched ${joinCites(actualDecisions)}. Verify the date against the cite, or cite '${caseNumber}' alone. ${recipe}`;
}

/** Guidance when RIS holds a VwGH decision on the cited date, but under another decision kind. */
function vwghKindMismatchGuidance(
  caseNumber: string,
  citedKind: VwghDecisionKind,
  citedDate: string,
  actualKinds: readonly string[],
): string {
  return `No ${vwghKindName(citedKind)} (${citedKind}) for '${caseNumber}' on ${citedDate} — Geschäftszahl "${caseNumber}" matched ${joinCites(actualKinds)} on ${citedDate}. Verify the decision kind (E Erkenntnis, B Beschluss) against the cite, or cite '${caseNumber}' alone. All matches: ris_search_case_law court: vwgh, case_number: ${JSON.stringify(caseNumber)}.`;
}

/**
 * Guidance for an unresolved norm citation. Takes the whole parse so the section type reaches
 * both the label and the retry recipe: `section_type` defaults to Paragraph once a section range
 * is set, so an Artikel recipe that omits it searches § N and returns zero even when the Artikel
 * exists. It is emitted for both types — the recipe is meant to be run verbatim, so it states the
 * filter rather than leaning on the default. A state-law miss carries its state into both
 * retries as `scope`, which otherwise defaults to federal law.
 *
 * After a spelled-out search (#141) the guidance says what that search read and both recipes take
 * either form of the name: RIS files a repealed law under its full title ("TelekommunikationsG
 * 2003") or, when the cite was its abbreviation all along, under the cited one ("BVergG 2006").
 *
 * `passedOver` are the pages that held only other laws or sections (#144): the guidance names
 * them, since one of them can be what the caller meant.
 */
function normGuidance(
  parsed: NormParse,
  date: string,
  stateHint: RisStateCode | undefined,
  passedOver: readonly NormPage[],
  spelledOut?: SpelledOutMiss,
  rejected?: string,
  articleFallback?: 'guarded' | 'missed',
): string {
  const { abbreviation, article, section, sectionType } = parsed;
  const state = spelledOut?.name.state ?? stateHint;
  const sectionLabel =
    section !== undefined
      ? article !== undefined
        ? `Art ${article} ${sectionMarker(sectionType)} ${section}`
        : `${sectionMarker(sectionType)} ${section}`
      : undefined;
  const head =
    rejected !== undefined
      ? rejectedFilter(rejected, '')
      : sectionLabel !== undefined
        ? `No document for ${abbreviation} ${sectionLabel} in force on ${date}.`
        : `No document for ${abbreviation} in force on ${date}.`;
  const others = otherMatches(
    new Set(passedOver.flatMap(({ otherLaws }) => otherLaws)),
    new Set(passedOver.flatMap(({ otherSections }) => otherSections)),
  );
  const matched =
    others === undefined
      ? ''
      : ` RIS matched ${others}, not the ${section === undefined ? 'law' : 'provision'} cited.${passedOver.map(({ unread }) => unread).join('')}`;
  let alsoSearched = '';
  let title = abbreviation;
  let wildcard = `${abbreviation}*`;
  if (spelledOut !== undefined) {
    const { name, page } = spelledOut;
    const fullTitle = withYear(name.full, name);
    alsoSearched = ` It was also searched as "${fullTitle}"${markerPhrase(name, stateHint)}${unreadMatchesPhrase(page)}`;
    title = eitherForm(withYear(name.short, name), fullTitle);
    // Without its own "*": "TelekommunikationsG*" also matches every Telekommunikationsgebühren… title.
    wildcard = eitherForm(name.short, `${name.full}*`);
  }
  const scope = state !== undefined ? `, scope: '${state}'` : '';
  const artikelNote =
    articleFallback === 'missed' && article !== undefined
      ? ` Also searched Art ${article} (section_type: 'Artikel'), which matched nothing — if the Artikel existed at another time, retry ris_search_legislation with title: '${title}', section_from/to: '${article}', section_type: 'Artikel'${scope}, include_all_versions: true.`
      : articleFallback === 'guarded' && article !== undefined && section !== undefined
        ? ` Art ${article} in ${abbreviation} contains §-numbered provisions, so Art ${article} was not returned in place of § ${section}.`
        : '';
  const retry =
    section !== undefined
      ? `retry ris_search_legislation with title: '${title}', section_from/to: '${section}', section_type: '${sectionType ?? 'Paragraph'}'${scope}, include_all_versions: true.`
      : `retry ris_search_legislation with title: '${title}'${scope}, include_all_versions: true.`;
  const stateNote =
    state === undefined ? ' State law resolves only with an explicit state hint.' : '';
  const gazetteNote =
    parsed.gazetteRef !== undefined ? ` ${gazetteLookupOffer(parsed.gazetteRef, stateHint)}` : '';
  return `${head}${matched}${alsoSearched}${artikelNote} If the provision existed at another time, ${retry} If the abbreviation is uncertain, search ris_search_legislation title: '${wildcard}'${scope}.${stateNote}${gazetteNote}`;
}

/** Actionable offer to look up a stripped gazette reference directly via `ris_lookup_citation`. */
function gazetteLookupOffer(gazetteRef: string, stateHint: RisStateCode | undefined): string {
  const needsState = /\bLGBl\b/i.test(gazetteRef) && !STATE_ORGAN.test(gazetteRef);
  const gazetteState = !needsState
    ? ''
    : stateHint !== undefined
      ? `, state: '${stateHint}'`
      : ' and a state hint';
  return `To look up the cited gazette issue directly, call ris_lookup_citation with citation: ${JSON.stringify(gazetteRef)}${gazetteState}.`;
}

/**
 * What a norm search matched in place of the cited provision, as a clause ("another law
 * (PassG-DV)"); undefined when it matched neither another law nor another section.
 */
function otherMatches(
  otherLaws: Iterable<string>,
  otherSections: Iterable<string>,
): string | undefined {
  const named = (one: string, many: string, names: readonly string[]) =>
    names.length === 0 ? [] : [`${names.length === 1 ? one : many} (${joinCites(names)})`];
  const parts = [
    ...named('another law', 'other laws', [...otherLaws]),
    ...named('another section', 'other sections', [...otherSections]),
  ];
  return parts.length === 0 ? undefined : parts.join(' and ');
}

/** What a title search that resolved nothing matched, as a clause: "nothing" for an empty page. */
function matchedClause({ otherLaws, otherSections }: NormPage): string {
  return `matched ${otherMatches(otherLaws, otherSections) ?? 'nothing'}`;
}

/**
 * The sentence naming what RIS files a federal law under when its record carries the cited name
 * only in part ("GVG-B 2005" for "GVG") or not at all: the likeliest law, which the record does
 * not confirm. Empty when the name stands whole in its abbreviation or title, when the cite gives
 * that abbreviation beside the name ("Führerscheingesetz (FSG)"), and for state law.
 */
function filedAsPhrase(hit: RisHit, { abbreviation }: NormParse): string {
  const { metadata } = hit;
  if (
    metadata.controller !== 'Bundesrecht' ||
    lawNameStanding(abbreviation, metadata) === 'whole' ||
    (metadata.abbreviation !== undefined &&
      lawNameStanding(metadata.abbreviation, { shortTitle: abbreviation }) === 'whole')
  ) {
    return '';
  }
  return ` RIS files the law returned under "${filedAs(hit)}", not "${abbreviation}": check that it is the law cited.`;
}

/** The sentence naming the label of a § returned from another place than the Artikel cited. */
function otherArticlePhrase({ metadata }: RisHit, parsed: NormParse): string {
  if (
    parsed.article === undefined ||
    (metadata.controller !== 'Bundesrecht' && metadata.controller !== 'Landesrecht') ||
    metadata.sectionLabel === undefined ||
    sectionFit(metadata.sectionLabel, parsed) === 'exact'
  ) {
    return '';
  }
  return ` The cite places § ${parsed.section} in Art ${parsed.article}; RIS files the provision returned as "${metadata.sectionLabel}".`;
}

/** A spelled-out search that found no document, with the page it compared. */
interface SpelledOutMiss {
  readonly name: ShortLawName;
  readonly page: RisSearchResult;
}

/** A title filter matching either form of a law's name — RIS reads `ODER` in `Titel` as "or". */
function eitherForm(short: string, full: string): string {
  return `${short} ODER ${full}`;
}

/**
 * The end of a sentence saying what a shortened name was read as: the state its marker selected,
 * and the state hint that marker overrode. Only the full stop for a name without a marker.
 */
function markerPhrase(name: ShortLawName, stateHint: RisStateCode | undefined): string {
  const state = RIS_STATES.find(({ code }) => code === name.state);
  if (state === undefined) return '.';
  const overridden =
    stateHint === undefined || stateHint === state.code
      ? ''
      : ` The cite names ${state.name}, so state ${stateHint} was not applied.`;
  return ` in the law of ${state.name}.${overridden}`;
}

/** The sentence a miss gains when its search matched more than the page compared; else empty. */
function unreadMatchesPhrase({ hits, total }: RisSearchResult): string {
  return total > hits.length
    ? ` Only the first ${hits.length} of its ${total} matches were compared, so the law may be among the rest.`
    : '';
}

/**
 * Guidance for a norm-routed citation no norm shape reads ("DSG §1, Artenschutz", a case number
 * forced to kind: norm) — nothing was searched, and a title search on the unread string is no
 * retry, so the fix is the citation's shape.
 */
function unreadableNormGuidance(citation: string): string {
  return `Could not read a norm citation from '${citation}'. A norm citation names a law by its abbreviation, with or without a §/Artikel number: '§ 6 DSG', 'Art 10 B-VG', 'DSG §1', or 'ABGB'. Formats: ris_list_reference topic citation_formats. For keyword search use ris_search_legislation with query.`;
}

/**
 * Guidance for a cite naming a §/Artikel number but no law ("Art6 Abs1") — nothing to search,
 * and a title search on the provision itself cannot succeed, so the fix is the missing law.
 */
function provisionWithoutLawGuidance(citation: string, provision: SectionOnly): string {
  if (provision.marker === 'ErwGr') return recitalGuidance(citation, provision.number);
  const label = `${provision.marker} ${provision.number}`;
  return `'${citation}' names a provision, ${label}, but no law, so nothing was searched. Add the law's abbreviation: '<abbr> ${label}'. Formats: ris_list_reference topic citation_formats.`;
}

/**
 * Guidance for a recital cite whose act is outside the EU-act set, or names no act — decided
 * offline: only EU acts carry recitals, and none that RIS consolidates (AEUV, EUV, EMRK) does.
 */
function recitalGuidance(citation: string, recital: string, act?: string): string {
  const cited =
    act !== undefined ? `recital ${recital} of ${act}` : `recital ${recital} but no act`;
  return `'${citation}' cites ${cited}. Only EU acts carry recitals, and RIS does not consolidate EU law, so nothing was searched. Find the act on EUR-Lex: https://eur-lex.europa.eu.`;
}

/**
 * Guidance for a norm citation naming an EU act RIS does not consolidate — decided offline, so
 * nothing was searched and no RIS retry can succeed. Names the act on EUR-Lex by CELEX (the cited
 * one, when the citation led with one), and the case-law `norm` filter that finds Austrian
 * decisions citing the provision, written the way `norms_cited` writes it. A `SectionOnly` cite
 * reaches it only behind a leading CELEX, which then labels it.
 */
function euGuidance(
  cite: NormParse | SectionOnly | string,
  act: EuAct | undefined,
  citedCelex: string | undefined,
): string {
  const celex = citedCelex ?? act?.celex;
  /*
   * The cite as labelled: its abbreviation and section; a bare section after a CELEX, by that
   * CELEX ("Art 6 of CELEX 32016R0679"); a rest that did not parse, as written.
   */
  let label: string;
  let identityCelex = celex;
  let caseLawNorm: string | undefined;
  if (typeof cite === 'string') {
    label = cite;
  } else if ('abbreviation' in cite) {
    if (cite.article !== undefined) {
      label = `${cite.abbreviation} Art ${cite.article}`;
      caseLawNorm = `${cite.abbreviation} Art${cite.article}`;
    } else {
      const marker = sectionMarker(cite.sectionType);
      label =
        cite.section !== undefined
          ? `${cite.abbreviation} ${marker} ${cite.section}`
          : cite.abbreviation;
      if (cite.section !== undefined) caseLawNorm = `${cite.abbreviation} ${marker}${cite.section}`;
    }
  } else {
    label = `${cite.marker} ${cite.number} of CELEX ${celex}`;
    identityCelex = undefined;
  }
  // A cited CELEX the set files under another act names only itself — the act is not guessed.
  const actName =
    act !== undefined && (citedCelex === undefined || citedCelex === act.celex)
      ? act.act
      : undefined;
  const identity = [actName, identityCelex !== undefined ? `CELEX ${identityCelex}` : undefined]
    .filter((part) => part !== undefined)
    .join(', ');
  const eurLex =
    celex !== undefined
      ? `Read it on EUR-Lex: https://eur-lex.europa.eu/legal-content/DE/TXT/?uri=CELEX:${celex}.`
      : 'Find the act on EUR-Lex: https://eur-lex.europa.eu.';
  const caseLaw =
    caseLawNorm !== undefined
      ? ` Austrian decisions citing it: ris_search_case_law with a court (vfgh, vwgh, bvwg, dsk, or justiz) and norm: '${caseLawNorm}'.`
      : '';
  return `${label} is EU law${identity !== '' ? `: ${identity}` : ''}. RIS does not consolidate EU law, so nothing was searched. ${eurLex}${caseLaw}`;
}

/**
 * Guidance for a cite led by an EU case-law CELEX ("62014CJ0362 Schrems", as VwGH and OGH cite a
 * CJEU judgment) — decided offline: it names a court decision, which no RIS application holds.
 */
function euCaseLawGuidance(citation: string, celex: string): string {
  const court = EU_COURT_BY_LETTER.get(celex.charAt(5)) ?? 'the EU courts';
  return `'${citation}' cites EU case law: a decision of ${court}, CELEX ${celex}. RIS holds Austrian law and decisions only, so nothing was searched. Read it on EUR-Lex: https://eur-lex.europa.eu/legal-content/DE/TXT/?uri=CELEX:${celex}.`;
}

/**
 * The sentence naming an entry's other cites — a comma-joined entry's other provisions, a
 * gazette string's later cites — empty when it names one.
 */
function othersPhrase(others: readonly string[] | undefined): string {
  if (others === undefined || others.length === 0) return '';
  return ` The entry also cites ${joinCites(others)} — look ${others.length === 1 ? 'it' : 'each'} up as its own citation.`;
}

/**
 * Guidance for a gazette citation whose number could not be read. The prefix classified it as
 * a gazette but no number/year pair was present, so no tier was ever searched — the retry is
 * a corrected citation or a date browse, not a different filter.
 */
function gazetteFormatGuidance(citation: string): string {
  return `Could not read a gazette number from '${citation}'. A gazette citation needs a number and a year — 'BGBl. I Nr. 165/1999', 'BGBl. I 1999 Nr. 165', 'BGBl. Nr. 194/1961', 'RGBl. Nr. 189/1902', or 'LGBl. Nr. 61/2026' with a state hint. Formats: ris_list_reference topic citation_formats. To search without a number, browse with ris_search_gazette published_from/published_to.`;
}

/**
 * Guidance for a gazette string whose first cite is in a gazette this lookup does not read
 * (`ABl.`, `dRGBl.`). A later cite names another entry — usually the act that amended or
 * repealed the first — so it is never searched in the first one's place.
 */
function unreadGazetteGuidance(cite: string): string {
  return `'${cite}' is not a gazette citation this lookup reads — it resolves BGBl., RGBl., StGBl., and GBlÖ numbers, and LGBl. numbers with a state hint or a Bundesland suffix (LGBlNÖ, LGBlBgld.) — so nothing was searched.`;
}

/**
 * The sentence a state route's answer gains when its organ's Bundesland overrode a state hint
 * naming another, so a caller who set the hint learns it went unused. Empty otherwise.
 */
function overriddenHintPhrase({ overriddenStateHint, state }: GazetteParse): string {
  const organ = RIS_STATES.find((candidate) => candidate.code === state);
  if (overriddenStateHint === undefined || organ === undefined) return '';
  return ` The organ names ${organ.name}, so state ${overriddenStateHint} was not applied.`;
}

/**
 * Guidance for a gazette citation that parsed but did not resolve, composed from the route
 * that missed. Each route gets only the hints that bear on it: the part sentence reaches the
 * two federal tiers that carry a part split, the state-hint sentence only the state route that
 * lacks one, and the legacy-series pointer only a state route that has one. A single shared
 * string sent every route but one somewhere it could not act on.
 */
function gazetteGuidance(parsed: GazetteParse): string {
  const { application, legacyApplication, needsState, number, part, state } = parsed;

  if (needsState) {
    return `Cannot resolve LGBl. Nr. ${number} without a state — each of the nine Bundesländer keeps its own Landesgesetzblatt, so nothing was searched. Set state to the issuing Bundesland and retry; codes: ris_list_reference topic states.`;
  }

  if (application === 'LgblAuth') {
    if (legacyApplication === 'Lgbl') {
      return `No gazette entry for ${number} in LgblAuth or the legacy Lgbl series — both were searched. The two are chronologically disjoint at that Bundesland's e-Recht switch, so a wrong year misses both. Verify the number and year against the cite; browse the surrounding range with ris_search_gazette scope: ${state ?? 'the Bundesland'}, published_from/published_to, adding state_era: legacy for the pre-switch series.`;
    }
    if (legacyApplication === 'LgblNO') {
      return `No gazette entry for ${number} in LgblAuth. Niederösterreich's pre-e-Recht LgblNO collection is indexed by Gliederungszahl, so an LGBl. number cannot resolve there. Call ris_search_gazette with scope: niederoesterreich, state_era: legacy and the Gliederungszahl as systematic_number. Use the full classification or its four-digit family. Browse by title or published_from/published_to if you lack the classification. For an authentic gazette citation, verify the number and year against the cite.`;
    }
    return `No gazette entry for ${number} in LgblAuth. Wien is carried in neither legacy series, so a pre-e-Recht Wiener number has no route here. Verify the number and year against the cite; browse the surrounding range with ris_search_gazette scope: wien, published_from/published_to.`;
  }

  if (application === 'BgblAlt') {
    return `No gazette entry for ${number} in BgblAlt, which covers 1848–1940 and carries no part split — RIS holds no federal gazette for 1941–1944. Verify the number and year against the cite; browse the surrounding range with ris_search_gazette published_from/published_to to find the actual number.`;
  }

  if (parsed.series === 'StGBl') {
    return `No gazette entry for ${number} in ${application}. RIS carries the Staatsgesetzblatt for 1918–1920 (BgblAlt) and 1945 (BgblPdf); from 1946 the federal gazette is the BGBl. Verify the number and year against the cite; browse the surrounding range with ris_search_gazette published_from/published_to to find the actual number.`;
  }

  const partLabel = part === undefined ? undefined : 'I'.repeat(Number(part.slice(-1)));
  const partHint =
    partLabel === undefined
      ? 'No part filter was applied, so the number or the year is the mismatch.'
      : `Part ${partLabel} was applied as a filter — verify it and the year against the cite.`;
  const pre1997 =
    application === 'BgblPdf'
      ? ' Parts I/II/III exist only from 1997; ris_search_gazette takes part: pre_1997 for an earlier issue.'
      : '';
  return `No gazette entry for ${number} in ${application}. ${partHint}${pre1997} Browse the surrounding range with ris_search_gazette published_from/published_to to find the actual number.`;
}

/** Join cites as "A and B" or "A, B and C". */
function joinCites(cites: readonly string[]): string {
  return cites.length > 1 ? `${cites.slice(0, -1).join(', ')} and ${cites.at(-1)}` : cites.join('');
}

/**
 * Split a gazette page by the cited series. RIS files several gazettes in one application
 * under one number space — the 1945 Staatsgesetzblatt beside the BGBl. in BgblPdf ("1/1945" is
 * both a proclamation and a currency ordinance), and in BgblAlt the gazettes that overlap in a
 * changeover year (RGBl./StGBl. 1918, StGBl./BGBl. 1920, BGBl./GBlÖ 1938) — so a number search
 * returns entries from gazettes the citation did not name. Those are `others`, cited by their
 * own series; a hit recording no gazette stays eligible, behind the ones confirmed to match.
 * `otherHits` counts those hits, which `others` (one cite per series) can undercount.
 */
function splitBySeries(
  hits: readonly RisHit[],
  cited: GazetteSeries | undefined,
  number: string,
): { eligible: RisHit[]; otherHits: number; others: string[] } {
  if (cited === undefined) return { eligible: [...hits], otherHits: 0, others: [] };
  const eligible: RisHit[] = [];
  const others = new Set<string>();
  for (const hit of hits) {
    const series = hitSeries(hit);
    if (series === undefined || series === cited) eligible.push(hit);
    else others.add(`${SERIES_LABEL[series]} Nr. ${number}`);
  }
  return { eligible, otherHits: hits.length - eligible.length, others: [...others] };
}

/** "an entry in another gazette series" or its plural, closing on what that makes it. */
function otherSeriesPhrase(others: readonly string[]): string {
  return others.length === 1
    ? 'an entry in another gazette series that shares its numbering'
    : 'entries in other gazette series that share its numbering';
}

/**
 * Guidance for a gazette number that matched only entries of gazettes other than the cited
 * one. The miss is the series, not the number, so the retry names the entry that did match.
 */
function gazetteSeriesGuidance(
  parsed: GazetteParse,
  application: GazetteApplication,
  others: readonly string[],
): string {
  const { number, part, series } = parsed;
  const label = series === undefined ? 'gazette' : SERIES_LABEL[series];
  const recipe = `number: ${JSON.stringify(number)}${part !== undefined ? `, part: ${part}` : ''}`;
  return `No ${label} entry for ${number} in ${application} — number "${number}" matched only ${joinCites(others)}, ${otherSeriesPhrase(others)}. Verify the series against the cite; if ${others[0]} is the entry meant, retry with that citation. All matches: ris_search_gazette ${recipe}.`;
}

/**
 * Distinct federal gazette parts across one result page, in part order, as Roman numerals —
 * RIS carries the part as `Teil1`/`Teil2`/`Teil3`, and no part at all before 1997.
 */
function distinctGazetteParts(hits: readonly RisHit[]): string[] {
  const parts = new Set<string>();
  for (const { metadata } of hits) {
    if (metadata.controller === 'Bundesrecht' && metadata.part !== undefined) {
      parts.add(metadata.part);
    }
  }
  return [...parts].sort().map((part) => {
    const digit = Number(part.slice(-1));
    return digit >= 1 && digit <= 3 ? 'I'.repeat(digit) : part;
  });
}

/**
 * Guidance for a partless federal BGBl. number that matched more than one part. From 1997 the
 * three parts number independently, so "BGBl. Nr. 50/2025" is three documents — a law, an
 * ordinance, and a treaty notice — and returning the first would answer a cite the caller may
 * not have meant. Mirrors the VwSlg collision: each candidate named, the retry stated.
 */
function gazetteAmbiguityGuidance(number: string, parts: readonly string[]): string {
  const cites = parts.map((part) => `BGBl. ${part} Nr. ${number}`);
  return `BGBl. Nr. ${number} names more than one gazette entry — number "${number}" matched ${joinCites(cites)}. From 1997 the federal gazette runs three parts that reuse numbers (I laws, II ordinances, III treaties), so the part is what picks one — retry with it, e.g. '${cites[0]}'. All matches: ris_search_gazette number: "${number}".`;
}

/**
 * Guidance for a case number no searched decision carries. `retry` is the second search, without
 * the sheet number, when one ran: the number it searched, or its failure as a sentence.
 */
function caseGuidance(gz: string, candidates: readonly RisCourtCode[], retry = '.'): string {
  return `No decision for '${gz}' in ${candidates.map(courtApplication).join(', ')}${retry} Pass court explicitly if known — Geschäftszahl format examples per court: ris_list_reference topic courts. Note Justiz carries selected decisions only. Keyword fallback: ris_search_case_law with query.`;
}

/** The sheet numbers left off a case number, named: `the sheet number "-5"`. */
function sheetNumberPhrase(sheets: readonly string[]): string {
  return `the sheet number${sheets.length === 1 ? '' : 's'} ${joinCites(sheets.map((sheet) => `"${sheet}"`))}`;
}

/** The sentence an answer read without a cited sheet number gains, and what that leaves open. */
function sheetlessPhrase(asWritten: string, sheets: readonly string[]): string {
  if (sheets.length === 0) return '';
  const [verb, unchecked] = sheets.length === 1 ? ['was', 'It was'] : ['were', 'They were'];
  return ` No decision was found under "${asWritten}", so ${sheetNumberPhrase(sheets)} ${verb} left off. ${unchecked} not checked: several decisions can share one case number.`;
}

/** A case-number search that found decisions carrying the number. */
interface CaseNumberPage {
  /** The hits that carry the number; RIS also answers with decisions that share a word of it. */
  readonly carried: readonly RisHit[];
  /** The number as searched. */
  readonly caseNumber: string;
  readonly court: RisCourtCode;
  readonly match: (hit: RisHit) => CaseNumberMatch | undefined;
  readonly result: RisSearchResult;
  /** The sheet numbers left off the cite for this search; empty when it ran as written. */
  readonly sheets: readonly string[];
}

/**
 * Find the decisions that carry a cited number: every candidate court searched for it as written,
 * then, since some courts store a sheet number and most do not (#145), every one without the sheet
 * numbers it carries. The string returned in their place is the miss's guidance. The second round
 * only corrects a miss, so RIS failing it leaves the miss standing with the failure named. A
 * search the request builder rejected (`null`) is not retried.
 */
async function findCaseNumber(
  caseNumber: string,
  candidates: readonly RisCourtCode[],
  search: (court: RisCourtCode, caseNumber: string) => Promise<RisSearchResult | null>,
  signal: AbortSignal,
): Promise<CaseNumberPage | string> {
  const pageOf = (
    result: RisSearchResult | null,
    court: RisCourtCode,
    { number, sheets }: SheetlessNumber,
  ): CaseNumberPage | undefined => {
    const match = matchCaseNumber(number);
    const carried = result?.hits.filter((hit) => match(hit) !== undefined) ?? [];
    return result === null || carried.length === 0
      ? undefined
      : { carried, caseNumber: number, court, match, result, sheets };
  };

  const retries: { readonly court: RisCourtCode; readonly sheetless: SheetlessNumber }[] = [];
  let rejected = false;
  for (const court of candidates) {
    const stored = storedCaseNumber(court, caseNumber);
    const result = await search(court, stored);
    if (result === null) rejected = true;
    const page = pageOf(result, court, { number: stored, sheets: [] });
    if (page !== undefined) return page;
    const sheetless = result === null ? undefined : withoutSheetNumbers(stored);
    if (sheetless !== undefined) retries.push({ court, sheetless });
  }
  const [first] = retries;
  if (first === undefined)
    return rejected ? rejectedFilter('case number') : caseGuidance(caseNumber, candidates);
  const { number, sheets } = first.sheetless;
  try {
    for (const { court, sheetless } of retries) {
      const result = await search(court, sheetless.number);
      if (result === null) rejected = true;
      const page = pageOf(result, court, sheetless);
      if (page !== undefined) return page;
    }
  } catch (err: unknown) {
    if (!isRisFailure(err, signal)) throw err;
    const second = `The second search, for "${number}" without ${sheetNumberPhrase(sheets)},`;
    if (rejected) return `${rejectedFilter('case number')}${failurePhrase(second, err)}`;
    return caseGuidance(caseNumber, candidates, `.${failurePhrase(second, err)}`);
  }
  if (rejected) return rejectedFilter('case number');
  return caseGuidance(
    caseNumber,
    candidates,
    `, nor for '${number}' without ${sheetNumberPhrase(sheets)}.`,
  );
}

/**
 * Guidance for a case number without a digit, decided offline: RIS drops punctuation ("!!!") from
 * the search and matches the whole court, and a wildcard ("G*") matches a whole register.
 */
function numberlessGuidance(caseNumber: string): string {
  return `'${caseNumber}' carries no number, so no court was searched. Geschäftszahl format examples per court: ris_list_reference topic courts. Keyword fallback: ris_search_case_law with query.`;
}

/** Guidance for a case number whose format names no court, under a forced kind — nothing ran. */
function undetectedCourtGuidance(gz: string): string {
  return `Could not tell which court '${gz}' belongs to from its format, so no court was searched. Pass court — Geschäftszahl format examples per court: ris_list_reference topic courts. Keyword fallback: ris_search_case_law with query.`;
}

/** A collection cite as given: label, number as cited, part letter, and the year after a slash. */
function citedCollection({ label, number, partLetter, year }: CollectionParse): string {
  return `${label} ${number}${partLetter === undefined ? '' : ` ${partLetter}`}${year === undefined ? '' : `/${year}`}`;
}

/**
 * Guidance for a collection citation whose one search matched nothing. A VfSlg miss names the
 * bare number VfGH stores, so the caller verifies the number rather than re-sending the filter. A
 * VwSlg cite reaches this without a year to window the second search with (#99), so it names that
 * search with the window left to the caller, and the cite that runs it here.
 */
function collectionGuidance(parsed: CollectionParse): string {
  const { filter, label, number, partLetter } = parsed;
  if (parsed.court === 'vfgh') {
    return `No decision for ${label} ${number} — Sammlungsnummer "${filter}" matched nothing. That filter is the bare number VfGH stores, matched dotted or undotted, so the number is the mismatch — verify it against the cite. Keyword fallback: ris_search_case_law court: vfgh with query.`;
  }
  const contains = containsFilter(number);
  const withYear = `${label} ${number}${partLetter === undefined ? '' : ` ${partLetter}`}/<year>`;
  return `No decision for ${citedCollection(parsed)} — Sammlungsnummer "${filter}" matched nothing. VwGH stores some older cites in other shapes ("VwSlg 0017 F/1947", "VwSlg. 1485 A/1950", "VwSlg 10414/A") that only "${contains}" reaches, and on its own that filter matches every number holding those digits: cite the decision year ("${withYear}"), which runs it here, or run it for that year — ris_search_case_law court: vwgh, collection_number: "${contains}", decided_from: "<year>-01-01", decided_to: "<year>-12-31".`;
}

/**
 * The second search of a VwSlg cite with a year, after the first found no decision of that year
 * (#99): the contains filter within the cited year's decision dates.
 */
interface CollectionFallback {
  /** The year as cited, compared against each row's years. */
  readonly citedYear: string;
  readonly filter: string;
  readonly from: string;
  readonly to: string;
  /** The four-digit year the window spans. */
  readonly year: string;
}

/** The fallback search as `ris_search_case_law` inputs, so a recipe reproduces it. */
function fallbackInputs({ filter, from, to }: CollectionFallback): string[] {
  return [
    'court: vwgh',
    `collection_number: ${JSON.stringify(filter)}`,
    `decided_from: ${JSON.stringify(from)}`,
    `decided_to: ${JSON.stringify(to)}`,
  ];
}

/**
 * Guidance for a VwSlg cite neither search found: the first matched nothing, the second no row
 * naming it. A second-search row naming the cited number and year under a part letter the cite
 * contradicts is never picked — the A and F series reuse numbers — but it is the likeliest
 * decision meant, so the guidance names it and the cite carrying its letter, as the year-mismatch
 * guidance names the cite of another year.
 */
function collectionFallbackGuidance(
  parsed: CollectionParse,
  fallback: CollectionFallback,
  hits: readonly RisHit[],
): string {
  const searched = `No decision for ${citedCollection(parsed)} — Sammlungsnummer "${parsed.filter}" matched nothing, and "${fallback.filter}" decided ${fallback.from} to ${fallback.to}`;
  const otherLetter = otherLetterCites(parsed, fallback, hits);
  if (otherLetter.length === 0) {
    return `${searched}, which finds the number in any shape VwGH stores it, matched no row naming that cite. Verify the number, the part letter (A administrative, F finance), and the year against the cite. Keyword fallback: ris_search_case_law court: vwgh with query.`;
  }
  const names = otherLetter.length === 1 ? 'which names' : 'each naming';
  return `${searched} matched ${joinCites(otherLetter.map(({ cite }) => cite))}, ${names} the cited number and year under another part letter. Verify the part letter (A administrative, F finance) against the cite; ${otherLetterRetry(parsed, otherLetter)}. All matches: ris_search_case_law ${fallbackInputs(fallback).join(', ')}.`;
}

/**
 * The sentence the year-mismatch guidance gains when the second search found the cited number
 * and year under another part letter — the first search's other years and that row are both
 * candidates for the decision meant. Empty when it found none, leaving that guidance as it was.
 */
function otherLetterAlsoPhrase(
  parsed: CollectionParse,
  fallback: CollectionFallback,
  hits: readonly RisHit[],
): string {
  const otherLetter = otherLetterCites(parsed, fallback, hits);
  if (otherLetter.length === 0) return '';
  const each = otherLetter.length === 1 ? '' : 'each ';
  return ` The second search also matched ${joinCites(otherLetter.map(({ cite }) => cite))}, ${each}the cited number and year under another part letter — ${otherLetterRetry(parsed, otherLetter)}.`;
}

/** The retry an other-letter miss names: the cite carrying that letter, when all rows carry one. */
function otherLetterRetry(
  parsed: CollectionParse,
  otherLetter: readonly { cite: string; letter: string }[],
): string {
  return retryWithCite([
    ...new Set(otherLetter.map(({ letter }) => citedCollection({ ...parsed, partLetter: letter }))),
  ]);
}

/** The retry a miss names: the one cite that may be the decision meant, else any of them. */
function retryWithCite(cites: readonly string[]): string {
  return cites.length === 1
    ? `if ${cites[0]} is the decision meant, retry with that cite`
    : 'retry with the cite of the decision meant';
}

/**
 * Guidance for a VwSlg cite whose second search kept rows naming more than one decision. A cite
 * without its part letter spans both series; with one, a row stored without a letter does not
 * rule its decision out — so each is named and none picked.
 */
function collectionFallbackAmbiguityGuidance(
  parsed: CollectionParse,
  fallback: CollectionFallback,
  matched: readonly string[],
): string {
  const picks =
    parsed.partLetter === undefined
      ? 'VwGH runs two collection series that reuse numbers (A administrative, F finance), so the part letter is what picks one — retry with the full cite.'
      : 'None of them contradicts the cited number, part letter, or year as VwGH stores it, so compare each against the cite.';
  return `${citedCollection(parsed)} names more than one decision — Sammlungsnummer "${parsed.filter}" matched no decision of ${fallback.year}, and "${fallback.filter}" decided ${fallback.from} to ${fallback.to} matched ${joinCites(matched)}. ${picks} All matches: ris_search_case_law ${fallbackInputs(fallback).join(', ')}.`;
}

/**
 * Why RIS failed a search, per error code: out of the lookup's one budget, unavailable, or an HTTP
 * status refusing it. A code missing here is this server's own failure, or a cancellation.
 */
const RIS_FAILURES: ReadonlyMap<JsonRpcErrorCode, string> = new Map([
  [JsonRpcErrorCode.Timeout, 'RIS did not answer in time'],
  [JsonRpcErrorCode.ServiceUnavailable, 'RIS was unavailable'],
  [JsonRpcErrorCode.RateLimited, 'RIS was limiting requests'],
  ...[
    JsonRpcErrorCode.Conflict,
    JsonRpcErrorCode.Forbidden,
    JsonRpcErrorCode.InvalidParams,
    JsonRpcErrorCode.InvalidRequest,
    JsonRpcErrorCode.NotFound,
    JsonRpcErrorCode.Unauthorized,
  ].map((code) => [code, 'RIS refused it'] as const),
]);

/**
 * True when RIS failed a search that only corrects a miss, so the miss stands with the failure
 * named rather than failing a lookup that already has an answer. False once the caller cancelled,
 * whose cancellation stays one.
 */
function isRisFailure(err: unknown, signal: AbortSignal): err is McpError {
  return !signal.aborted && err instanceof McpError && RIS_FAILURES.has(err.code);
}

/**
 * The sentence a miss gains when RIS failed a second search (`search`, the sentence's subject),
 * which might have found the cite; `error` is its {@link isRisFailure} failure.
 */
function failurePhrase(search: string, error: McpError): string {
  const advice = searchRefusalAdvice(error);
  if (advice) return ` ${search} failed — ${advice}`;
  return isUnretryableUpstream(error)
    ? ` ${search} failed — RIS answers it the same way every time — so retrying will not help.`
    : ` ${search} failed — ${RIS_FAILURES.get(error.code)} — so retry the same citation shortly.`;
}

/**
 * Guidance for a collection citation that named more than one decision. A VwSlg cite with no
 * part letter leaves the filter's wildcard spanning both VwGH series, which reuse numbers; a
 * VfSlg number cited without its year can name a 1919–1920 decision and a 1921 one, since
 * numbering restarted in 1921. Either way the match is not one decision plus alternatives but
 * several distinct cites, and returning the first would answer a decision the caller did not
 * cite.
 */
function collectionAmbiguityGuidance(parsed: CollectionParse, matched: readonly string[]): string {
  const picks =
    parsed.court === 'vwgh'
      ? 'VwGH runs two collection series that reuse numbers (A administrative, F finance), so the part letter is what picks one'
      : 'VfSlg numbering restarted in 1921, so a number from the 1919–1920 volumes names a later decision too, and the year is what picks one';
  return `${parsed.label} ${parsed.number} names more than one decision — Sammlungsnummer "${parsed.filter}" matched ${joinCites(matched)}. ${picks} — retry with the full cite. All matches: ris_search_case_law court: ${parsed.court}, collection_number: ${JSON.stringify(parsed.filter)}.`;
}

/**
 * Guidance for a collection number that matched, but no decision of the year cited. The number
 * is right and the year is the mismatch, so the retry names each cite the number does match.
 */
function collectionYearGuidance(parsed: CollectionParse, cites: readonly string[]): string {
  const { court, filter } = parsed;
  const cited = citedCollection(parsed);
  const each = cites.length === 1 ? '' : 'each ';
  const dated =
    court === 'vwgh'
      ? `${each}dated another year by both its decision date and its Sammlungsnummer`
      : `${each}decided in another year (VfSlg volumes run by decision year)`;
  return `No decision for ${cited} — Sammlungsnummer "${filter}" matched ${joinCites(cites)}, ${dated}. Verify the year against the cite; ${retryWithCite(cites)}. All matches: ris_search_case_law court: ${court}, collection_number: ${JSON.stringify(filter)}.`;
}

/** The matches beyond the one resolved; undefined when it was the only match. */
function matchesBeyondFirst(total: number): number | undefined {
  return total > 1 ? total - 1 : undefined;
}

/**
 * The "N more matched" tail of a resolution note: the search-tool call that lists every match,
 * written as that tool's own inputs (`key: value`, free text JSON-quoted, codes bare) carrying
 * the filter the lookup searched with. Without the filter the call lists the whole court,
 * collection, or gazette rather than the alternatives counted. Empty when nothing else matched.
 */
function alternativesRecipe(
  alternatives: number | undefined,
  searchTool: string,
  inputs: readonly string[],
): string {
  if (alternatives === undefined) return '';
  return ` ${alternatives} more matched — list them with ${searchTool} ${inputs.join(', ')}.`;
}

/** The number a stored VfGH `Sammlungsnummer` leads with, thousands dots inside. */
const STORED_COLLECTION_NUMBER = /\d[\d.]*\d|\d/;

/** A collection number as compared: no thousands dots, no leading zeros ("17" for "0017"). */
function collectionDigits(number: string): string {
  return number.replace(/\./g, '').replace(/^0+(?=\d)/, '');
}

/** The second search's filter for a cited number: its digits, wildcarded on both sides. */
function containsFilter(number: string): string {
  return `*${collectionDigits(number)}*`;
}

/**
 * A stored VwGH `Sammlungsnummer`, read from its start: an optional "VwSlg" label (dotted or not),
 * the number, a part letter before or after the slash, and the year after it. VwGH stores most as
 * "VwSlg 18000 A/2010", and some, decided up to 1987, as "VwSlg 0017 F/1947", "VwSlg. 1485 A/1950",
 * "VwSlg 544 /F1952", "VwSlg 64  A/1947", "VwSlg 10414/A", "VwSlg 7775/A/1970", or "VwSlg 9766/79".
 * Every part after the number is optional, so the first match attempt that reaches it succeeds.
 */
const STORED_VWSLG =
  /^\s*(?:VwSlg\.?\s*)?(\d[\d.]*\d|\d)\s*([AF])?\s*(?:\/\s*([AF])?\s*\/?\s*(\d+)?)?/i;

/** A stored VwGH `Sammlungsnummer` as read; undefined when it opens with no label or number. */
function readStoredVwSlg(
  stored: string,
): { letter?: string; number: string; year?: string } | undefined {
  const m = STORED_VWSLG.exec(stored);
  if (m?.[1] === undefined) return;
  const letter = (m[2] ?? m[3])?.toUpperCase();
  return {
    number: collectionDigits(m[1]),
    ...(letter !== undefined && { letter }),
    ...(m[4] !== undefined && { year: m[4] }),
  };
}

/**
 * What one hit says about the cited decision: the cite it names and the years it is dated by.
 * A VfGH hit speaks for the cited decision only when its `Sammlungsnummer` leads with the cited
 * number — a Rechtssatz listing several ("17330 - 17898") carries the decision date of its first
 * number's decision (2004-10-13, while 17.898 was decided 2006) and confirms only that one. VfSlg
 * volumes run by decision year, so a VfGH hit is dated by its decision year and named as the
 * number plus that year. A VwGH hit speaks for it when its stored value, read by
 * `readStoredVwSlg`, names the cited number and a part letter that does not contradict the cited
 * one — a row stored without a letter contradicts none. It is also dated by the year its stored
 * value carries, which RIS sometimes sets to the Geschäftszahl year ("VwSlg 6843 A/1964", decided
 * 1966) or misprints ("VwSlg 2524 A/19852"), so a cite under either year resolves; it is named by
 * that stored value.
 */
function citedDecision(
  parsed: CollectionParse,
  { metadata }: RisHit,
): { cite: string; years: string[] } | undefined {
  if (metadata.controller !== 'Judikatur' || metadata.collectionNumber === undefined) return;
  const stored = metadata.collectionNumber;
  const decided = /^\d{4}/.exec(metadata.decisionDate ?? '')?.[0];
  if (parsed.court === 'vfgh') {
    const lead = STORED_COLLECTION_NUMBER.exec(stored)?.[0];
    if (lead?.replace(/\./g, '') !== parsed.number.replace(/\./g, '') || decided === undefined) {
      return;
    }
    return { cite: `VfSlg ${parsed.number}/${decided}`, years: [decided] };
  }
  const read = readStoredVwSlg(stored);
  if (read === undefined || read.number !== collectionDigits(parsed.number)) return;
  if (
    read.letter !== undefined &&
    parsed.partLetter !== undefined &&
    read.letter !== parsed.partLetter
  ) {
    return;
  }
  const years = [decided, read.year].filter((year): year is string => year !== undefined);
  return years.length === 0 ? undefined : { cite: stored, years };
}

/**
 * The second search for a VwSlg cite with a year whose first search found no decision of that
 * year (#99). The labelled prefix never reaches the other shapes VwGH stores (`readStoredVwSlg`) —
 * nor a two-space one, since RIS collapses repeated spaces in the filter value — but RIS takes a
 * wildcard on either side, so "*<n>*" reaches every one. On its own it matches every number
 * holding those digits, so the cited year's decision dates bound it; a two-digit year windows the
 * latest year ending in those digits, up to this one. The window keys on the decision year, so a
 * variant row labelled with another year resolves under its decision year only. Undefined for a
 * VfSlg cite (VfGH stores the bare number), a cite without a year, and a year of neither four nor
 * two digits, which names no window.
 */
function collectionFallback(
  parsed: CollectionParse,
  today: string,
): CollectionFallback | undefined {
  const { court, number, year } = parsed;
  if (court !== 'vwgh' || year === undefined || (year.length !== 4 && year.length !== 2)) return;
  const thisYear = Number(today.slice(0, 4));
  const spanned = year.length === 4 ? year : String(thisYear - ((thisYear - Number(year)) % 100));
  return {
    citedYear: year,
    filter: containsFilter(number),
    from: `${spanned}-01-01`,
    to: `${spanned}-12-31`,
    year: spanned,
  };
}

/** A cited year against a hit's; a two-digit year on either side compares on its last two digits. */
function sameYear(cited: string, year: string): boolean {
  return cited.length === 2 || year.length === 2
    ? cited.slice(-2) === year.slice(-2)
    : cited === year;
}

/**
 * The hits a cited year keeps: those dated to the cited decision in that year. Every hit when
 * the cite carries no year, or when no hit is dated to the cited decision — the year then goes
 * unchecked, so a number RIS holds only inside another number's Rechtssatz still resolves as
 * before. Empty means the number matched, but only decisions of other years.
 */
function hitsOfCitedYear(parsed: CollectionParse, hits: readonly RisHit[]): readonly RisHit[] {
  const { year } = parsed;
  if (year === undefined) return hits;
  const dated = hits.flatMap((hit) => {
    const decision = citedDecision(parsed, hit);
    return decision === undefined ? [] : [{ hit, years: decision.years }];
  });
  if (dated.length === 0) return hits;
  return dated.filter(({ years }) => years.some((y) => sameYear(year, y))).map(({ hit }) => hit);
}

/** Distinct cites one case-law result page names for the cited number, in hit order. */
function distinctCites(parsed: CollectionParse, hits: readonly RisHit[]): string[] {
  const seen = new Set<string>();
  for (const hit of hits) {
    const decision = citedDecision(parsed, hit);
    if (decision !== undefined) seen.add(decision.cite);
  }
  return [...seen];
}

/**
 * The second search's rows naming the cited number and year under a part letter the cite
 * contradicts, each as its stored value with that letter, in hit order. A row is dated as
 * `citedDecision` dates it — its decision year or the year its stored value carries. Empty for
 * a cite without a letter, which no row contradicts.
 */
function otherLetterCites(
  parsed: CollectionParse,
  fallback: CollectionFallback,
  hits: readonly RisHit[],
): { cite: string; letter: string }[] {
  const { partLetter, ...anyLetter } = parsed;
  if (partLetter === undefined) return [];
  const found = new Map<string, string>();
  for (const hit of hits) {
    const decision = citedDecision(anyLetter, hit);
    if (decision === undefined) continue;
    const letter = readStoredVwSlg(decision.cite)?.letter;
    if (
      letter !== undefined &&
      letter !== partLetter &&
      decision.years.some((year) => sameYear(fallback.citedYear, year))
    ) {
      found.set(decision.cite, letter);
    }
  }
  return [...found].map(([cite, letter]) => ({ cite, letter }));
}

/* ------------------------------------------------------------------------------------ */
/* Output shape                                                                          */
/* ------------------------------------------------------------------------------------ */

/**
 * Flat result. `record` is a passthrough object (the linter's escape hatch): the exact
 * normalized shape the corresponding search tool returns flows through to structuredContent
 * via the reused `toRecord` mapper, without re-declaring each field here.
 */
const LookupResultSchema = z.object({
  found: z
    .boolean()
    .describe('True when the citation resolved to a single best-matching document.'),
  kind: z
    .enum(['unknown', 'norm', 'gazette', 'case_number', 'collection_number'])
    .describe(
      'What the citation parsed as — "unknown" when it did not classify into any route, or is an RIS ELI link in a layout this lookup does not read whose path is no gazette cite followed only by date, language, or format segments, such as a provision’s path cut before its document number ("/eli/bgbl/i/1999/165/A2P4").',
    ),
  resolution_note: z
    .string()
    .optional()
    .describe('Which application and filter resolved the citation. Present when found is true.'),
  record: z
    .object({})
    .passthrough()
    .optional()
    .describe(
      'The resolved document, in the same normalized shape the corresponding search tool returns — ris_search_legislation for a norm, ris_search_case_law for a case or collection number, ris_search_gazette for a gazette. Present when found is true.',
    ),
  alternatives_count: z
    .number()
    .optional()
    .describe(
      'Documents that also matched beyond the one returned — present only when more than one matched. List them all with the search tool named in resolution_note.',
    ),
  guidance: z
    .string()
    .optional()
    .describe('Next-step guidance naming a concrete tool. Present when found is false.'),
});

/** The resolver's result — contextual-types each handler return so `kind` stays a literal. */
type LookupResult = z.infer<typeof LookupResultSchema>;

/**
 * Render any resolved record generically — every field of every record shape appears. Every RIS
 * string goes through `escapeMarkdownInline` (array elements one by one, joined by an authored
 * ", ") and every URL through `markdownLink` — a bare URL field as its own label, a nested one
 * (`content_urls`) under its key — so a CommonMark parse reads back the `structuredContent`
 * value. An array of objects (`decisions`) is a bullet list, one item per object, after every
 * other field: a field line below a list would read as part of its last item. The keys are the
 * record's own field names.
 */
function renderRecord(record: Readonly<Record<string, unknown>>): string {
  const lines: string[] = [];
  const lists: string[] = [];
  for (const [key, value] of Object.entries(record)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      if (value.some((item) => typeof item === 'object')) {
        lists.push(`**${key}**:`, ...value.map((item: object) => `- ${renderFields(item)}`));
      } else if (value.length > 0) {
        lines.push(
          `**${key}**: ${value.map((item) => escapeMarkdownInline(String(item))).join(', ')}`,
        );
      }
    } else if (typeof value === 'object') {
      const fields = renderFields(value);
      if (fields !== '') lines.push(`**${key}**: ${fields}`);
    } else if (typeof value === 'string') {
      lines.push(
        `**${key}**: ${WEB_URL.test(value) ? markdownLink(value, value) : escapeMarkdownInline(value)}`,
      );
    } else {
      lines.push(`**${key}**: ${String(value)}`);
    }
  }
  return [...lines, ...lists].join('\n');
}

export const risLookupCitation = tool('ris_lookup_citation', {
  title: 'Resolve Austrian Legal Citation',
  description:
    'Resolve a single Austrian legal citation to its canonical RIS document deterministically — no keyword search. A mark closing the sentence a citation was copied from ("§ 6 DSG.", "RS0022961;"), whole-citation outer parentheses ("(§ 6 Abs 1 DSG)", "(RS0022961)", parenthesized ELIs), and unmatched edge parentheses are dropped while balanced inner parentheses ("Art. 6 (1) B-VG", "(EU) 2016/679", "6 Ob 56/21k (22.1.2022)") stay intact. For lists and ranges ("§§ 2 f AVRAG", "§ 6 und § 7 DSG"), only the first provision resolves. A single § with spaced f tries the letter suffix first. A leading GZ label is optional. A date after the court ("VwGH 27.6.2022, Ra 2021/03/0328") or after the number with vom or parentheses selects the decision by date. Four routes are auto-detected from the citation shape (or forced with kind): a norm citation — section-first ("§ 6 DSG", "Art 10 B-VG", Roman Artikel like "Art. XLII EGZPO" / "Art. XIIIa EGZPO" / "Art. V § 1 GGG" converted to Arabic), abbreviation-first ("DSG §1", "EMRK Art8", "GGG Art. 5, § 1" — merging a bare Artikel with a following lawless ", §" while keeping separate-law items like "DSG Art. 2, § 28 VwGVG" split — the shape ris_search_case_law returns in norms_cited; a joined entry like "DSG §1, §24", "StPO §252, StPO §281 Abs1 Z4 B", "§ 6 DSG, FPG § 52" or "DSG § 6 i.d.g.F. und § 7" — switching laws across commas or word joiners ("DSG §5 iVm B-VG, Art 9", "DSG § 5 iVm B-VG Art 9, Art 10"), keeping own-law items like "§ 28 VwGVG" verbatim, keeping later versions with their laws and carrying an Artikel onto later §§ ("GGG Art5 §1, §2") — or one joining full norms with ". " like "ZPO §179. ZPO §275 Abs2", resolves its first provision and names the rest), a bare abbreviation like "ABGB" or "1. COVID-19-JuBG", or a title with its abbreviation ("Verwaltungsgerichtsverfahrensgesetz (VwGVG)" resolves to § 0. For a missing or ambiguous provision such as "Art. 6 Konvention zum Schutze der Menschenrechte und Grundfreiheiten (EMRK)", § 0 must confirm both names before lookup by law ID. Duplicate provisions are distinguished by original publication.), with sub-provisions, abbreviated or spelled out (Abs/Absatz, Z/Ziffer including lettered forms like "Z 5b", Nr, TP, lit/litera, sublit, Buchst., and Abschnitt/Abschn. including compact "AbschnA" — accepting an optional trailing ")" like "Abs 1)", "Z 1)", "lit. a)", or "Abschnitt A)" — plus ordinal or numbered Satz/Halbsatz/Satzteil/Teilsatz/Fall/Teilstrich/Spiegelstrich/Gedankenstrich/Unterabsatz/Alternative/Variante and short forms HS/TS/UAbs, and "(1)"), leading sentence words ("gemäß § 6 DSG", "gemäß DSG § 6", "im Sinne des DSG § 6"), lowercase definite articles directly before the law ("§ 879 des ABGB", "§ 7 der MSV", "Art. 6 Abs. 1 der DSGVO"), the version a law is cited in ("ABGB idF 2. ErwSchG §254", "§ 9 BFA-VG in der Fassung BGBl. I Nr. 56/2018", "i.d.F.", "in der Stammfassung", "(zuletzt) geändert durch|mit" / "novelliert durch|mit", "ABGB aF §140", ",aF" / "a.F." / "a. F." / "nF", plus current-version "idgF" / "i.d.g.F." / "idjgF" / "in der geltenden Fassung" without a version-not-applied note unless followed by an amending gazette), and a trailing promulgation gazette after a provision and a real law name ("§ 28 Abs. 1 VwGVG, BGBl. I Nr. 33/2013", offered in miss guidance if the provision is not found; a provision citing only a generic act kind such as "§ 5 des Bundesgesetzes BGBl. Nr. 51/1991" or "§ 1 BG BGBl 1985/104" is looked up by provision and original gazette. A conflicting act type rules out a match. Enactment dates are unchecked. Without a unique match, auto tries the gazette and names the unresolved provision, while kind: norm offers a gazette retry) dropped, genitive head-noun endings normalized ("Bundes-Verfassungsgesetzes", "Strafgesetzbuchs", "Statuts der Landeshauptstadt Graz", while keeping nominative titles with an internal "des" such as "Gesetz zum Schutze des Hausrechtes" intact), the spelled-out form RIS decision pages repeat each cite in ("Paragraph 61, Absatz 2, FPG") read like "§ 61 Abs 2 FPG", and a long title read by its short form after the dash ("StaatsanwaltschaftsG - StAG §35") — resolves through consolidated federal law (on federal lookups without a state hint, "GFK", "FlKonv", and "Genfer Flüchtlingskonvention" — alone or in parenthesized alias/title pairs such as "Genfer Flüchtlingskonvention (GFK)" or "Konvention über die Rechtsstellung der Flüchtlinge (GFK)" — map directly to "Konvention über die Rechtsstellung der Flüchtlinge"), or a Bundesland with a state hint, as in force today or on in_force_as_of (when an "Art. X § Y" citation such as "Art. 6 § 1 EMRK" finds no § Y and no other § Y<letter> of the same law, one fallback search checks Art. X and accepts an exact match only when no hit of the same law on the page carries §), while an EU act RIS does not consolidate (DSGVO, the Charter, EuGVVO, the EC Treaty as EG, EGV, or EG-Vertrag), or an EU act cited by its number ("RL 2006/123/EG", "VO (EG) 178/2002"), returns found: false pointing to EUR-Lex without a search (citing Art X when an Artikel is named, as in "Art. 6 § 1 DSGVO"); a gazette citation ("BGBl. I Nr. 165/1999", "BGBI." with capital I, spelled-out/screen-reader "Bundesgesetzblatt Teil eins, Nr. 165 aus 1999" / "Landesgesetzblatt Nr. 40 aus 2026" / "römisch" parts and "<n> aus <yyyy>" when a real number/year pair is present, year-first "BGBl I 2018/24", year-before-Nr. "BGBl. I 1999 Nr. 165" / "RGBl. 1916 Nr. 427", pre-2004 "BGBl. Nr. 194/1961", imperial "RGBl. Nr. 189/1902", "StGBl. Nr. 1/1945", or "LGBl. Nr. 61/2026" with a state hint) routes to the right federal era tier by year — the 1945 Staatsgesetzblatt sits in the 1945–2003 tier beside the BGBl. — or to a state Landesgesetzblatt — falling back to that Bundesland’s pre-e-Recht series when the citation predates its switch — and a string of several cites, as a consolidated record’s promulgation joins them ("BGBl. Nr. 267/1967 zuletzt geändert durch BGBl. I Nr. 17/2026"), resolves by its first cite alone, its prefix, part, and number read from that cite, and names each later cite with its linking words without searching it, while a first cite in a gazette this lookup does not read ("ABl.Nr. 52/2006 …") returns found: false without a search; a case number ("Ro 2026/03/0016", "G 287/2022", "14Os49/26a", "2025-0.934.677", "W256 …") is matched to its court — a leading VfGH, VwGH, OGH, BVwG, or DSB names it ("VfGH G 13/2025"), court skips detection, and ambiguous formats probe up to two courts; an ECLI ("ECLI:AT:VFGH:2026:G13.2025") resolves to the decision that carries it; a Justiz Rechtssatz number — RS for an OGH headnote ("RS0022961", "RIS-Justiz RS0022961 [T3, T7]"), an OLG’s or LG’s own prefix for theirs ("RW0001127") — resolves to that headnote through Justiz whatever the court hint, its bracketed T numbers (Beisätze inside the same Rechtssatz) not searched; a VwGH Geschäftszahl may carry a trailing E or B decision kind (optional VS) plus German or numeric date ("2006/08/0319 E 19. Dezember 2007", "Ra 2021/03/0328 E VS 27. Juni 2022 RS 3", "Ra 2023/21/0101 B 09.02.2026") — impossible calendar dates return found: false offline without a search, while valid dates search the bare Geschäftszahl in one request and filter by decision_date and E/B kind (Erkenntnis/ErkenntnisVS, Beschluss/BeschlussVS) before ranking or RS-ordinal selection, returning found: false naming RIS’s actual date(s) and kind(s) on mismatch — and/or a trailing Rechtssatz ordinal ("Ra 2023/21/0160 RS 3", "86/07/0091, RS 7", "Ra 2022/08/0132, Rechtssatz 3") that resolves to that decision’s headnote whose rechtssatz_ordinal it names, not the one whose ECLI ends in that number (a separate sequence), or a paragraph number ("Ra 2022/04/0049, Rz 31", "Rn 99") that is not searched, the decision text resolving; a collection number ("VfSlg 19.632/2012", "VwSlg 18.000 A/2010") resolves through the VfGH/VwGH collection to a decision of the year cited, matched against its decision year or, on VwGH, also the year its Sammlungsnummer carries (a two-digit year compares on its last two digits); a VwSlg cite with a year whose first search finds no decision of that year is searched once more as "*1485*" within that year’s decision dates (a two-digit year spans the latest year ending in it), which reaches the other shapes VwGH stores older cites in ("VwSlg 0017 F/1947", "VwSlg. 1485 A/1950", "VwSlg 10414/A"), taking only a row that names the cited number, a part letter not contradicting the cited one, and the year; a number that matched only other years, or on that second search only rows under another part letter, comes back as found: false naming each cite it does match, and a cite naming more than one decision — a VwSlg cite without its part letter (the A and F series reuse numbers), or a VfSlg number from the 1919–1920 volumes without its year (VfSlg numbering restarted in 1921) — comes back as ambiguous with each cite named rather than resolved to one of them. For federal law, a space can stand for a filed hyphen ("IG L" → IG-L), with literal abbreviations first. An exact short title ("Immissionsschutzgesetz – Luft") ranks ahead of a longer title containing it. Matches are ranked before one is picked: a norm resolves to the hit whose abbreviation is the cited one, then the cited one plus a year ("EStG" → EStG 1988), then the cited one without a year RIS’s abbreviation omits, when the law’s short title carries it ("AlVG 1977" → AlVG), the exact §/Artikel label ahead of a prefixed one ("§ 1" before "Art. 2 § 1"), and a cite whose year matches nothing ("VwGVG 2014 §28") is searched once more without it, taking only the law filed under the cited abbreviation without that year and first promulgated no later than it ("VwGVG 2014" → VwGVG, not "AVG 1950" → the AVG of 1991), for a year no later than in_force_as_of’s; a law name the courts shorten that still matches nothing ("PrivatstiftungsG §17", "NotariatsO", "SchwerarbeitsV") is searched once more under its full title (Privatstiftungsgesetz), taking only the cited provision of the law that title or, in state law, that abbreviation names, its year agreeing with a cited one, and a state marker before or after the name ("Krnt JagdG 2000", "RaumOG Tir") makes that search one of the named state’s law; a federal hit whose record names another act ("PassG-DV" for "PassG §14") or a lettered section beside the cited one ("§ 62a" for "ApoG §62") is never returned — past another law the two searches above still run — and a miss names what RIS matched, while a looser federal match is returned with the name RIS files it under in resolution_note ("GVG-B 2005" for "GVG"); a case number resolves only to a document that carries it — the decision text, then a Rechtssatz that decision leads, then one that lists it — in any letter case and with or without the spaces around its letters ("4 Ob 28/01y"; RIS finds nothing for a number with a space on both sides of its dash), with a trailing "ua" or "u.a." set aside, a number cited without its register word ("2026/03/0027" for Ra 2026/03/0027) matching behind one stored as cited, and a cite joining several numbers ("V56/2024, G99/2024") needing all of them, and when no decision carries the number as written, the sheet number after it ("Ra 2026/03/0027-5", "W221 1436056-1/5E") is left off for one more search per court, unchecked and named in resolution_note, while a case number without a digit or a law name without a Latin letter returns found: false without a search; a gazette cite resolves only to an entry of the gazette it names (StGBl. and BGBl. share numbers in 1945, as the older gazettes do in their changeover years); and a "BGBl. Nr." cite without its part that matches more than one of parts I/II/III (from 1997 they reuse numbers) comes back as ambiguous with each part named. An RIS ELI link — the eli or document_url a consolidated-law or authentic-gazette record carries ("https://www.ris.bka.gv.at/eli/bgbl/1974/60/P75/NOR12029618", "https://www.ris.bka.gv.at/eli/bgbl/II/2026/317/20261103") — is read first under kind auto, before any cite shape: a consolidated provision’s ELI resolves as a norm to the provision whose document number it ends in, in force or not, with in_force_as_of and state not applied, and an authentic gazette’s ELI resolves as a gazette to the entry it names; an /eli/ path in another layout that spells a gazette cite (/eli/bgbl/{I|II|III}/{year}/{number}, /eli/lgbl/{state}/{year}/{number}, or /eli/{bgbl|rgbl|stgbl|gbloe}/{year}/{number} with no part, as before 1997) followed by nothing but date, language, or format segments ("/eli/bgbl/II/2026/317", "/eli/bgbl/1974/60") is classified as that cite, and any other /eli/ layout, such as a provision’s path cut before its document number, returns found: false with kind unknown, nothing searched. Returns the single best-matching document in the same shape as the corresponding search tool, with alternatives_count when more than one matched. A citation that cannot be classified or resolved returns found: false with next-step guidance — it never throws for a miss; only an upstream RIS outage is an error. For keyword rather than citation lookup, use ris_search_legislation or ris_search_case_law.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    citation: z
      .string()
      .describe(
        'The legal citation to resolve, e.g. "§ 6 DSG" or "DSG §1", "§§ 6 und 7 DSG" (first provision), "VwGH 27.6.2022, Ra 2021/03/0328", "OGH 6 Ob 56/21k (22.1.2022)", "GZ 2026-0.863.263", "Art 10 B-VG", "BGBl. I Nr. 165/1999", "BGBl I 2018/24", or "RGBl. 1916 Nr. 427", "Ro 2026/03/0016" or "VfGH G 13/2025", "Ra 2023/21/0160 RS 3", "2006/08/0319 E 19. Dezember 2007 RS 2", "ECLI:AT:VFGH:2026:G13.2025", "RS0022961", "VfSlg 19.632/2012", or an RIS ELI link like "https://www.ris.bka.gv.at/eli/bgbl/1974/60/P75/NOR12029618".',
      ),
    kind: z
      .enum(['auto', 'norm', 'gazette', 'case_number', 'collection_number'])
      .default('auto')
      .describe(
        'Force a route, or auto (default) to classify by shape; only auto reads an RIS ELI link. Set explicitly when the citation shape is ambiguous.',
      ),
    court: foldCodeCase(z.enum(CASE_NUMBER_COURT_CODES).optional(), {
      definition: 'ris_lookup_citation',
      field: 'court',
    }).describe(
      'Court hint for a case number — short-circuits court detection, and a leading court name, to this court. An ECLI’s own court segment takes precedence; the hint is searched only for a segment this lookup does not map. A Rechtssatz number (RS0022961) always searches justiz, whatever the hint. Codes: ris_list_reference topic courts, minus normenliste (a norm index, which carries no case numbers).',
    ),
    state: foldStateNames(z.enum(STATE_CODES).optional(), {
      definition: 'ris_lookup_citation',
      field: 'state',
    }).describe(
      'Bundesland hint — routes a norm to that state’s consolidated law (LrKons) and an LGBl. gazette to that state’s Landesgesetzblatt (LgblAuth, then the legacy Lgbl series for a citation predating the state’s e-Recht switch). Not applied to an ELI, which names its own, or to a state gazette organ carrying its Bundesland ("LGBlNÖ Nr. 72/2016", "LGBlBgld. Nr. 3/1976"), which is searched in the state it names; a shortened law name carrying its own state marker ("Krnt JagdG 2000") is searched under its full title in that state.',
    ),
    in_force_as_of: isoDateString
      .optional()
      .describe(
        'For a norm, resolve the version in force on this date (YYYY-MM-DD). Defaults to today in Austria. Not applied to an ELI, which names one version.',
      ),
    include_decisions: z
      .boolean()
      .default(false)
      .describe(
        'Add decisions to a resolved headnote: every decision it covers, with date, text link, and the annotation (Beisatz) that decision added — it shows which decision a [T1] refers to. justiz, vfgh, and verg headnotes list them; any other record is unchanged.',
      ),
  }),
  output: LookupResultSchema,
  errors: [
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
      when: 'A routed RIS search was unreachable, returned a server error, or served an HTML error page. An unparseable or unresolvable citation is NOT this error — it returns found: false.',
      retryable: true,
      recovery: 'RIS is temporarily unavailable — retry the same citation after a short delay.',
    },
    {
      reason: 'upstream_timeout',
      code: JsonRpcErrorCode.Timeout,
      when: 'A routed RIS search did not answer within the request deadline.',
      retryable: true,
      recovery:
        'RIS did not answer in time — retry the same citation shortly, or pass kind plus a court or state hint so fewer routes are tried.',
    },
  ],

  async handler(input, ctx): Promise<LookupResult> {
    /*
     * Every route reads the citation with its letters composed ("ü", never "u" plus a combining
     * mark; #177) and without the marks closing it: the full stop of the sentence it was copied
     * from (#147), or the ";" ending the VwGH's `norms_cited` entries of the 1990s and 2000s
     * ("AbgEO §53;"). Under kind auto or norm, a leading CELEX is stripped before
     * classification and kept. An EU case-law CELEX names a court decision, not an act, and is
     * answered here. A post-Lisbon TFEU/TEU CELEX leaves the rest to resolve as usual, since RIS
     * consolidates both treaties; any other names an EU act RIS does not hold, so the cite is an
     * EU miss carrying that CELEX.
     */
    const readsNorm = input.kind === 'auto' || input.kind === 'norm';
    const raw = stripOuterParens(composeText(input.citation.replace(LINE_BREAKS, ' ')).trim());
    const lead = readsNorm ? splitLeadingCelex(raw) : null;
    if (lead?.celex.startsWith(CASE_LAW_SECTOR)) {
      return {
        found: false,
        kind: input.kind === 'norm' ? 'norm' : 'unknown',
        guidance: euCaseLawGuidance(raw, lead.celex),
      };
    }
    const rest = lead?.rest ?? raw;
    const withoutGeneral = readsNorm ? dropGeneralReference(rest) : rest;
    const today = todayInAustria();
    const asOf = input.in_force_as_of ?? today;
    const citation =
      readsNorm || input.kind === 'gazette'
        ? normalizeSpelledGazettes(withoutGeneral, Number(today.slice(0, 4)))
        : withoutGeneral;
    const euCelex = lead !== null && !TREATY_CELEX.test(lead.celex) ? lead.celex : undefined;
    const courtHint = input.court;
    const stateHint = input.state;
    const caseLawRecord = (hit: RisHit, application: string) =>
      toCaseLawRecord(hit, application, { includeDecisions: input.include_decisions });

    /**
     * Map an upstream failure to its declared reason and a rejected deterministic filter
     * (`ValidationError`) to a not-resolved `null`.
     */
    const runSearch = async (
      run: () => Promise<RisSearchResult>,
    ): Promise<RisSearchResult | null> => {
      try {
        return await run();
      } catch (err: unknown) {
        if (!(err instanceof McpError)) throw err;
        if (err.code === JsonRpcErrorCode.ServiceUnavailable) {
          throw ctx.fail('upstream_error', err.message, unretryableUpstreamData(err));
        }
        if (err.code === JsonRpcErrorCode.Timeout) {
          throw ctx.fail('upstream_timeout', err.message);
        }
        if (err.code === JsonRpcErrorCode.ValidationError) {
          return null;
        }
        throw failApiError(err, ctx);
      }
    };
    /**
     * Every search this lookup sends — a second court, the legacy gazette series, a cite retried
     * without its year or spelled out — runs on one search budget measured from the first
     * request, so the lookup settles inside the client's request timeout however many it chains (#85).
     */
    const budget: SharedSearchBudget = {};

    /*
     * An ELI on an RIS host names one document, so under kind auto it is read before the
     * citation is classified (#110): its path carries gazette-shaped segments
     * ("/eli/bgbl/1974/60/P75/NOR12029618") the gazette classifier would take for a cite. It is
     * read from the citation with its line breaks, which the URL parser drops itself, or as the
     * https link when it was copied without its scheme. A refused path that spells a gazette cite is
     * classified as that cite, as before; a forced kind parses the link as a citation, and a
     * Dokument.wxe web view, which is no ELI, is classified as before.
     */
    const eli =
      input.kind === 'auto' ? readEliCitation(stripOuterParens(input.citation.trim())) : null;
    if (eli !== null && 'error' in eli) {
      return { found: false, kind: 'unknown', guidance: eliLinkGuidance(eli.error) };
    }
    if (eli?.kind === 'consolidated') {
      /*
       * The document number names one version of one provision. RIS finds it by full text, and
       * a version no longer in force only when no in-force date is sent, so neither
       * in_force_as_of nor a state flag goes with it.
       */
      const result = await runSearch(() =>
        getRisService().searchLegislation(
          { application: eli.application, pageSize: RANKED_PAGE_SIZE, query: eli.documentNumber },
          ctx,
          budget,
        ),
      );
      if (!result)
        return { found: false, kind: 'norm', guidance: rejectedFilter('ELI document number') };
      const hit = result.hits.find((candidate) => candidate.documentNumber === eli.documentNumber);
      if (hit === undefined) {
        return { found: false, kind: 'norm', guidance: eliNormGuidance(eli) };
      }
      const unapplied =
        input.in_force_as_of !== undefined || stateHint !== undefined
          ? ' in_force_as_of and state do not apply to an ELI, which names one version of one provision.'
          : '';
      ctx.log.info('Citation resolved', {
        application: eli.application,
        kind: 'norm',
        total: result.total,
      });
      return {
        found: true,
        kind: 'norm',
        record: toLegislationRecord(hit, eli.application),
        resolution_note: `Resolved via ris_search_legislation (${eli.application}) — query "${eli.documentNumber}", the document number the ELI ends in, across every version.${unapplied}`,
      };
    }
    if (eli?.kind === 'gazette') {
      const params: GazetteSearchParams = {
        application: eli.application,
        number: eli.number,
        pageSize: RANKED_PAGE_SIZE,
        ...(eli.application === 'BgblAuth' ? { part: eli.part } : { state: eli.state }),
      };
      const result = await runSearch(() => getRisService().searchGazette(params, ctx, budget));
      if (!result)
        return { found: false, kind: 'gazette', guidance: rejectedFilter('ELI gazette number') };
      const hit = result.hits.find((candidate) => candidate.documentNumber === eli.documentNumber);
      if (hit === undefined) {
        return { found: false, kind: 'gazette', guidance: eliGazetteGuidance(eli) };
      }
      ctx.log.info('Citation resolved', {
        application: eli.application,
        kind: 'gazette',
        total: result.total,
      });
      return {
        found: true,
        kind: 'gazette',
        record: toGazetteRecord(hit, eli.application),
        resolution_note: `Resolved via ris_search_gazette (${eli.application}) — ${eliGazetteFilters(eli).phrase}, from the ELI, which names entry ${eli.documentNumber}.`,
      };
    }

    const unlabelled = withoutCaseLabel(citation);
    const route =
      input.kind !== 'auto'
        ? input.kind
        : euCelex !== undefined
          ? 'norm'
          : classify(unlabelled, courtHint);

    if (route === null) {
      const hint =
        CASE_NUMBER_SHAPE.test(citation) && !/\/\/|\/eli\/|\b(?:Nr\.|idF)/i.test(citation)
          ? ' For a case number, pass court explicitly. See ris_list_reference topic courts.'
          : '';
      return { found: false, kind: 'unknown', guidance: unknownGuidance(citation) + hint };
    }

    if (route === 'collection_number') {
      const parsed = parseCollection(citation);
      if (!parsed) {
        return {
          found: false,
          kind: 'collection_number',
          guidance: `Could not read a collection number from '${citation}'. Expected 'VfSlg 19.632/2012' or 'VwSlg 18.000 A/2010'. Fallback: ris_search_case_law court: vfgh | vwgh with query.`,
        };
      }
      const result = await runSearch(() =>
        getRisService().searchCaseLaw(
          { collectionNumber: parsed.filter, court: parsed.court, pageSize: RANKED_PAGE_SIZE },
          ctx,
          budget,
        ),
      );
      if (!result)
        return {
          found: false,
          kind: 'collection_number',
          guidance: rejectedFilter('collection number'),
        };
      const hits = result.hits;
      /*
       * The cited year narrows the page before the ambiguity check and the pick: one number can
       * name decisions of several years — VfSlg 8 a 1919 decision and a 1921 one, VwSlg 8000
       * an A/1971 and an F/2005 — and a number that matched only other years is a miss naming
       * those cites, never a wrong-year hit. The first search sends no year.
       */
      const eligible = hitsOfCitedYear(parsed, hits);
      const hit = pickRanked(eligible, decisionTextRank);
      if (hit === undefined) {
        const missed =
          hits.length === 0
            ? undefined
            : collectionYearGuidance(parsed, distinctCites(parsed, hits));
        const fallback = collectionFallback(parsed, today);
        if (fallback === undefined) {
          return {
            found: false,
            kind: 'collection_number',
            guidance: missed ?? collectionGuidance(parsed),
          };
        }
        let second: RisSearchResult | null;
        try {
          second = await runSearch(() =>
            getRisService().searchCaseLaw(
              {
                collectionNumber: fallback.filter,
                court: 'vwgh',
                decidedFrom: fallback.from,
                decidedTo: fallback.to,
                pageSize: RANKED_PAGE_SIZE,
              },
              ctx,
              budget,
            ),
          );
        } catch (err: unknown) {
          if (!isRisFailure(err, ctx.signal)) throw err;
          const failure = failurePhrase(
            `The second search for the other shapes VwGH stores old cites in, Sammlungsnummer "${fallback.filter}" decided ${fallback.from} to ${fallback.to},`,
            err,
          );
          return {
            found: false,
            kind: 'collection_number',
            guidance:
              missed === undefined
                ? `No decision for ${citedCollection(parsed)} — Sammlungsnummer "${parsed.filter}" matched nothing.${failure} Keyword fallback: ris_search_case_law court: vwgh with query.`
                : `${missed}${failure}`,
          };
        }
        if (!second)
          return {
            found: false,
            kind: 'collection_number',
            guidance: rejectedFilter('alternate collection number'),
          };
        /*
         * A contains filter matches other numbers holding the cited digits ("VwSlg 170 A/1947"
         * for 17), so a row counts only when its stored value names the cited number, a part
         * letter that does not contradict the cited one, and an agreeing year — and rows naming
         * more than one decision are reported, never picked from.
         */
        const kept = second.hits.filter((candidate) =>
          citedDecision(parsed, candidate)?.years.some((year) =>
            sameYear(fallback.citedYear, year),
          ),
        );
        const matched = distinctCites(parsed, kept);
        if (matched.length > 1) {
          return {
            found: false,
            kind: 'collection_number',
            guidance: collectionFallbackAmbiguityGuidance(parsed, fallback, matched),
          };
        }
        const picked = pickRanked(kept, decisionTextRank);
        if (picked === undefined) {
          const secondHits = second.hits;
          return {
            found: false,
            kind: 'collection_number',
            guidance:
              missed === undefined
                ? collectionFallbackGuidance(parsed, fallback, secondHits)
                : `${missed}${otherLetterAlsoPhrase(parsed, fallback, secondHits)}`,
          };
        }
        const application = courtApplication('vwgh');
        // The count is the second search's matches, bleed included — what its recipe lists.
        const alternatives = matchesBeyondFirst(second.total);
        ctx.log.info('Citation resolved', { application, kind: route, total: second.total });
        return {
          found: true,
          kind: 'collection_number',
          record: caseLawRecord(picked, application),
          resolution_note: `Resolved via ris_search_case_law (${application}) — Sammlungsnummer "${fallback.filter}" decided ${fallback.from} to ${fallback.to}, after "${parsed.filter}" matched no decision of ${fallback.year}.${alternativesRecipe(alternatives, 'ris_search_case_law', fallbackInputs(fallback))}`,
          ...(alternatives !== undefined && { alternatives_count: alternatives }),
        };
      }
      /*
       * A cite that leaves more than one decision standing names none of them: a VwSlg cite
       * carrying no part letter leaves the wildcard spanning both series, which reuse numbers,
       * and a VfSlg number cited without its year can name a 1919–1920 decision and a 1921 one.
       * Returning the first would present a decision the caller never cited as the resolution,
       * so a span that actually shows up in the results is reported as such.
       */
      if (parsed.court === 'vfgh' || parsed.partLetter === undefined) {
        const matched = distinctCites(parsed, eligible);
        if (matched.length > 1) {
          return {
            found: false,
            kind: 'collection_number',
            guidance: collectionAmbiguityGuidance(parsed, matched),
          };
        }
      }
      const application = courtApplication(parsed.court);
      const alternatives = matchesBeyondFirst(result.total);
      ctx.log.info('Citation resolved', { kind: route, application, total: result.total });
      return {
        found: true,
        kind: 'collection_number',
        record: caseLawRecord(hit, application),
        resolution_note: `Resolved via ris_search_case_law (${application}) — Sammlungsnummer "${parsed.filter}".${alternativesRecipe(
          alternatives,
          'ris_search_case_law',
          [`court: ${parsed.court}`, `collection_number: ${JSON.stringify(parsed.filter)}`],
        )}`,
        ...(alternatives !== undefined && { alternatives_count: alternatives }),
      };
    }

    /**
     * A generic act word ("Bundesgesetz") identifies no title. Try its promulgation
     * before falling back to the gazette in auto mode. A forced gazette stays a gazette.
     */
    const norm =
      route === 'norm' ||
      (route === 'gazette' && input.kind === 'auto' && NORM_EXPLICIT.test(citation))
        ? parseNorm(citation)
        : null;
    let unresolvedProvision = '';
    if (
      norm &&
      'abbreviation' in norm &&
      norm.gazetteRef &&
      norm.section !== undefined &&
      norm.sectionType !== undefined &&
      euCelex === undefined &&
      isGenericActKind(norm.abbreviation)
    ) {
      const ref = norm.gazetteRef;
      const gazette = routeGazette(ref, stateHint);
      const word = actWord(norm.abbreviation);
      const enactment =
        word.length < norm.abbreviation.length ? ' The cited enactment date was not checked.' : '';
      const ignoredState =
        stateHint && gazette?.series
          ? ` The gazette is federal or imperial, so state ${stateHint} was not applied.`
          : '';
      const label = `${norm.article ? `Art ${norm.article} ` : ''}${sectionMarker(norm.sectionType)} ${norm.section}`;
      const application = gazette?.state ? 'LrKons' : 'BrKons';
      // A gazette in a later norm belongs to that norm. Keep the original and its amendments together.
      const laterGazettes = new Set(
        norm.others?.flatMap((cite) => [...cite.matchAll(NUMBER_PAIRS)].map((match) => match[0])),
      );
      const versions = othersPhrase(
        parseGazette(citation, stateHint).others.filter(
          (cite) => !laterGazettes.has(FIRST_NUMBER_PAIR.exec(cite)?.[0] ?? ''),
        ),
      );
      let reason: string;
      if (gazette === null || gazette.needsState) {
        reason = 'A complete gazette citation including the state for LGBl. is required.';
      } else {
        const params: LegislationSearchParams = {
          application,
          gazetteNumber: gazette.number,
          inForceAsOf: asOf,
          sectionFrom: norm.section,
          sectionTo: norm.section,
          sectionType: norm.sectionType,
          pageSize: RANKED_PAGE_SIZE,
          ...(gazette.state && { state: gazette.state }),
        };
        ctx.signal.throwIfAborted();
        // Keep the last eight seconds of the shared 48 s for the original gazette route.
        if (route === 'gazette') budget.firstSearchReserveMs = 8_000;
        const page = await runSearch(() =>
          getRisService().searchLegislation(params, ctx, budget),
        ).catch((error: unknown) => {
          if (!isRisFailure(error, ctx.signal)) throw error;
          return failurePhrase('The provision search', error).trimStart();
        });
        const pick =
          typeof page === 'string'
            ? page
            : page === null
              ? rejectedFilter('gazette and provision')
              : provisionByPublication(page, norm, gazette, asOf);
        if (typeof pick !== 'string') {
          const version = norm.versionCited
            ? ' The version the cite names was not applied. Set in_force_as_of to a date it was in force.'
            : '';
          const scope = gazette.state ? `, scope: ${gazette.state}` : '';
          const { hit, typeNote } = pick;
          ctx.log.info('Citation resolved', { application, kind: 'norm', total: 1 });
          return {
            found: true,
            kind: 'norm',
            record: toLegislationRecord(hit, application),
            resolution_note: `Resolved via ris_search_legislation (${application}) — ${label}, original gazette "${ref}"${scope}, in force ${asOf}.${overriddenHintPhrase(gazette)}${ignoredState}${typeNote}${enactment}${version}${versions}${omittedProvisions(norm)}`,
          };
        }
        reason = pick;
      }
      unresolvedProvision = ` ${label} ("${norm.abbreviation}") was not resolved for ${asOf}. ${reason}${ignoredState}${enactment}${norm.versionCited ? ' The version the cite names was not applied.' : ''}${versions}${omittedProvisions(norm, false)}`;
      if (route === 'norm') {
        return {
          found: false,
          kind: 'norm',
          guidance: `${unresolvedProvision.trimStart()}${gazette ? overriddenHintPhrase(gazette) : ''} ${gazetteLookupOffer(ref, stateHint)}`,
        };
      }
    }

    if (route === 'norm') {
      const parsed = norm;
      /*
       * An EU act RIS does not consolidate is decided here, before any request: every retry the
       * miss guidance would offer (other versions, a wildcard title, a state hint) searches a
       * corpus that cannot hold it, and a bare abbreviation would match a title that merely
       * mentions the act. A state hint does not bypass it. An act cited bare by its number
       * ("RL 2006/123/EG") reads as no norm shape, so the whole cite is the act.
       */
      const euAct =
        parsed === null
          ? euActOf(citation)
          : 'abbreviation' in parsed
            ? euActOf(parsed.abbreviation)
            : undefined;
      if (euAct !== undefined || euCelex !== undefined) {
        return {
          found: false,
          kind: 'norm',
          guidance: `${euGuidance(parsed ?? citation, euAct, euCelex)}${parsed ? omittedProvisions(parsed, false) : ''}`,
        };
      }
      if (parsed && 'marker' in parsed) {
        return {
          found: false,
          kind: 'norm',
          guidance: provisionWithoutLawGuidance(citation, parsed),
        };
      }
      if (parsed?.recital !== undefined) {
        return {
          found: false,
          kind: 'norm',
          guidance: recitalGuidance(citation, parsed.recital, parsed.abbreviation),
        };
      }
      if (!parsed || !LATIN_LETTER.test(parsed.abbreviation)) {
        return { found: false, kind: 'norm', guidance: unreadableNormGuidance(citation) };
      }
      const application: LegislationApplication = stateHint !== undefined ? 'LrKons' : 'BrKons';
      const aliased =
        stateHint === undefined ? resolveFederalAlias(parsed.abbreviation) : undefined;
      const normTarget = aliased === undefined ? parsed : { ...parsed, abbreviation: aliased };
      // The version a cite names ("idF 2. ErwSchG", "aF") is never applied (#82, #86).
      const versionPhrase = normTarget.versionCited
        ? ` The version the cite names was not applied: this is the text in force ${asOf}. To read that version, pass in_force_as_of a date it was in force.`
        : '';
      let complete = true;
      interface NormAttempt {
        readonly lawFound: boolean;
        readonly passedOver: readonly NormPage[];
        readonly result: LookupResult;
        readonly spelledOut?: SpelledOutMiss;
      }
      const resolveNorm = async (target: NormParse): Promise<NormAttempt> => {
        const params: LegislationSearchParams & { readonly title: string } = {
          application,
          inForceAsOf: asOf,
          pageSize: RANKED_PAGE_SIZE,
          title: target.abbreviation,
          ...(target.section !== undefined && {
            sectionFrom: target.section,
            sectionTo: target.section,
            sectionType: target.sectionType,
          }),
          ...(stateHint !== undefined && { state: stateHint }),
        };
        const passedOver: NormPage[] = [];
        let lawFound = false;
        let spelledOut: SpelledOutMiss | undefined;
        const rejected = (filter: string): NormAttempt => {
          complete = false;
          return {
            lawFound,
            passedOver,
            result: {
              found: false,
              kind: 'norm',
              guidance: `${normGuidance(target, asOf, stateHint, passedOver, spelledOut, filter)}${omittedProvisions(target, passedOver.length > 0)}`,
            },
            ...(spelledOut !== undefined && { spelledOut }),
          };
        };
        const pair =
          resolveFederalAlias(target.abbreviation) === undefined
            ? readLawPair(target.abbreviation)
            : undefined;
        const paired =
          pair &&
          (await resolveLawPair(pair, target, params, ctx.signal, (query) => {
            ctx.signal.throwIfAborted();
            return runSearch(() => getRisService().searchLegislation(query, ctx, budget));
          }));
        const pairedMissResult = (guidance: string, extra = ''): NormAttempt => {
          complete = false;
          const version = target.versionCited
            ? ' The version the cite names was not applied. Pass in_force_as_of a date it was in force.'
            : '';
          const gazette = target.gazetteRef
            ? ` ${gazetteLookupOffer(target.gazetteRef, stateHint)}`
            : '';
          return {
            lawFound: false,
            passedOver,
            result: {
              found: false,
              kind: 'norm',
              guidance: `${guidance}${version}${gazette}${omittedProvisions(target)}${extra}`,
            },
            ...(spelledOut !== undefined && { spelledOut }),
          };
        };
        if (paired && 'guidance' in paired && !paired.canRetryTitle) {
          return pairedMissResult(paired.guidance);
        }
        const pairedMiss = paired && 'guidance' in paired ? paired : undefined;
        const pairedHit = paired && 'hit' in paired ? paired : undefined;
        const fallbackPage = paired && 'fallbackPage' in paired ? paired.fallbackPage : undefined;
        let result: RisSearchResult | undefined;
        if (pairedHit !== undefined) {
          result = pairedHit.page;
        } else if (fallbackPage !== undefined) {
          result = fallbackPage;
        } else if (pairedMiss === undefined) {
          const fetched = await runSearch(() =>
            getRisService().searchLegislation(params, ctx, budget),
          );
          if (!fetched) return rejected('legislation');
          result = fetched;
        }
        const firstPage =
          pairedHit === undefined && pairedMiss === undefined && result !== undefined
            ? readNormPage(result, target, pair, stateHint)
            : undefined;
        let hit = firstPage
          ? pickRanked(firstPage.candidates, normRank(target, pair))
          : pairedHit?.hit;
        // The search that resolved the cite, and what it searched in place of the title cited.
        let search: LegislationSearchParams = pairedHit?.query ?? params;
        let retitledPhrase = pairedHit?.note ?? '';
        /*
         * The pages that held no candidate. Another title is searched only after one, and only
         * while RIS has not shown the cited law itself without the section: a search the request
         * builder rejected (`null`) is not retried.
         */
        const searchOn = (page: RisSearchResult, read: NormPage) => {
          if (page.total > page.hits.length) complete = false;
          if (read.candidates.length > 0) return false;
          passedOver.push(read);
          lawFound ||= read.lawFound;
          return !read.lawFound;
        };
        /*
         * A cite ending in a year RIS's title omits ("VwGVG 2014") matches nothing, or only other
         * laws, so it is searched once more without the year, taking only a hit that is the cited
         * law (#80).
         */
        let unresolved =
          pairedMiss !== undefined ||
          (firstPage !== undefined && result !== undefined && searchOn(result, firstPage));
        const yearless = unresolved && pair === undefined ? yearlessCite(target, asOf) : undefined;
        let searchedClause = firstPage
          ? `Title "${target.abbreviation}" ${matchedClause(firstPage)}`
          : `Title "${target.abbreviation}" matched nothing`;
        if (yearless !== undefined) {
          const yearlessParse = { ...target, abbreviation: yearless.base };
          const yearlessSearch = { ...params, title: yearless.base };
          const retried = await runSearch(() =>
            getRisService().searchLegislation(yearlessSearch, ctx, budget),
          );
          if (!retried) return rejected('title without the year');
          const retriedPage = readNormPage(retried, yearlessParse);
          unresolved = searchOn(retried, retriedPage);
          const retriedHit = pickRanked(
            retriedPage.candidates.filter((candidate) => isYearlessMatch(candidate, yearless)),
            normRank(yearlessParse),
          );
          if (retriedHit !== undefined) {
            result = retried;
            hit = retriedHit;
            search = yearlessSearch;
            retitledPhrase = ` ${searchedClause}, so the year was dropped.`;
          } else if (retriedPage.otherLaws.length + retriedPage.otherSections.length > 0) {
            searchedClause += ` and "${yearless.base}" ${matchedClause(retriedPage)}`;
          }
        }
        /*
         * Nor does a name the courts shorten ("PrivatstiftungsG §17"): RIS files the law under its
         * full title, so a name no search above found the law by is searched once more spelled out,
         * taking only a hit that is the cited law and provision (#141). A state marker on the name
         * ("Krnt JagdG 2000") selects that state's law over the hint, and since some states file a
         * law under its short form, a state search takes either.
         */
        const euMiss = pair !== undefined ? pairedEuGuidance(pair, target, asOf) : undefined;
        const shortName =
          unresolved && euMiss === undefined ? readShortLawName(target.abbreviation) : undefined;
        if (shortName !== undefined) {
          const state = shortName.state ?? stateHint;
          const spelledSearch: typeof params =
            state === undefined
              ? { ...params, title: shortName.full }
              : {
                  ...params,
                  application: 'LrKons',
                  state,
                  title: eitherForm(shortName.short, shortName.full),
                };
          const page = await runSearch(() =>
            getRisService().searchLegislation(spelledSearch, ctx, budget),
          );
          if (!page) return rejected('spelled-out title');
          const eligible =
            pair === undefined
              ? page.hits
              : page.hits.filter(
                  (candidate) =>
                    (candidate.metadata.controller === 'Bundesrecht' ||
                      candidate.metadata.controller === 'Landesrecht') &&
                    pairAbbreviationCompatible(pair, candidate.metadata, state),
                );
          const picked = pickShortLaw(eligible, target, shortName, asOf, state);
          if (picked !== undefined) {
            result = page;
            hit = picked.hit;
            search = spelledSearch;
            retitledPhrase = ` ${searchedClause}, so it was read as "${picked.readAs}"${markerPhrase(shortName, stateHint)}`;
          } else {
            searchOn(page, readNormPage(page, { ...target, abbreviation: shortName.full }));
            spelledOut = { name: shortName, page };
          }
        }
        // The spaced-f route tries both literal readings before considering a different title.
        if (
          !hit &&
          complete &&
          euMiss === undefined &&
          !target.spacedF &&
          (pairedMiss !== undefined || (firstPage !== undefined && !firstPage.lawFound))
        ) {
          const spelling = umlautSpelling(target.abbreviation);
          const name = spelling === undefined ? undefined : readLawName(spelling);
          if (name !== undefined) {
            ctx.signal.throwIfAborted();
            const state = name.state ?? stateHint;
            const corrected: typeof params = {
              ...params,
              title: withYear(name.full, name),
              ...(state !== undefined && { application: 'LrKons', state }),
            };
            try {
              const page = await runSearch(() =>
                getRisService().searchLegislation(corrected, ctx, budget),
              );
              if (!page) return rejected('umlaut spelling');
              let eligible = page.hits;
              if (pair !== undefined) {
                const umlautPair: LawPair = {
                  title: umlautSpelling(pair.title) ?? pair.title,
                  abbreviation: umlautSpelling(pair.abbreviation) ?? pair.abbreviation,
                };
                eligible = page.hits.filter(
                  (candidate) =>
                    (candidate.metadata.controller === 'Bundesrecht' ||
                      candidate.metadata.controller === 'Landesrecht') &&
                    (pairAbbreviationCompatible(pair, candidate.metadata, state) ||
                      pairAbbreviationCompatible(umlautPair, candidate.metadata, state)),
                );
              }
              const picked = pickShortLaw(eligible, target, name, asOf, state);
              if (picked) {
                search = corrected;
                result = page;
                hit = picked.hit;
                retitledPhrase = ` The title "${target.abbreviation}" matched under the umlaut spelling "${picked.readAs}"${markerPhrase(name, stateHint)}`;
              }
            } catch (error) {
              if (!isRisFailure(error, ctx.signal)) throw error;
              if (pairedMiss !== undefined) {
                return pairedMissResult(
                  pairedMiss.guidance,
                  failurePhrase('The umlaut spelling search', error),
                );
              }
              return {
                lawFound,
                passedOver,
                result: {
                  found: false,
                  kind: 'norm',
                  guidance: `${normGuidance(target, asOf, stateHint, passedOver, spelledOut)}${omittedProvisions(target)}${failurePhrase('The umlaut spelling search', error)}`,
                },
                ...(spelledOut !== undefined && { spelledOut }),
              };
            }
          }
        }
        if (hit === undefined || result === undefined) {
          if (pairedMiss !== undefined) {
            return pairedMissResult(pairedMiss.guidance);
          }
          if (euMiss !== undefined) {
            return pairedMissResult(euMiss);
          }
          return {
            lawFound,
            passedOver,
            result: {
              found: false,
              kind: 'norm',
              guidance: `${normGuidance(target, asOf, stateHint, passedOver, spelledOut)}${omittedProvisions(target)}`,
            },
            ...(spelledOut !== undefined && { spelledOut }),
          };
        }
        const alternatives = matchesBeyondFirst(result.total);
        // A retry takes only the cited law, under the title its note names.
        const lawPhrase =
          pairedHit === undefined && search === params ? filedAsPhrase(hit, target) : '';
        const byLaw = search.lawId !== undefined;
        const filter = byLaw ? `law_id: "${search.lawId}"` : `title "${search.title}"`;
        const sectionPhrase =
          search.sectionFrom !== undefined
            ? `, ${sectionMarker(search.sectionType)} ${search.sectionFrom}`
            : '';
        const recipe = [
          byLaw ? filter : `title: ${JSON.stringify(search.title)}`,
          ...(search.sectionFrom !== undefined
            ? [
                `section_from: ${JSON.stringify(search.sectionFrom)}`,
                `section_to: ${JSON.stringify(search.sectionTo)}`,
                `section_type: ${search.sectionType ?? 'Paragraph'}`,
              ]
            : []),
          `in_force_as_of: ${JSON.stringify(asOf)}`,
          ...(search.state !== undefined ? [`scope: ${search.state}`] : []),
        ];
        ctx.log.info('Citation resolved', {
          application: search.application,
          kind: route,
          total: result.total,
        });
        return {
          lawFound: true,
          passedOver,
          result: {
            found: true,
            kind: 'norm',
            record: toLegislationRecord(hit, search.application),
            resolution_note: `Resolved via ris_search_legislation (${search.application}) — ${filter}${sectionPhrase}, in force ${asOf}.${retitledPhrase}${versionPhrase}${search.sectionType === 'Artikel' ? '' : otherArticlePhrase(hit, target)}${omittedProvisions(target)}${lawPhrase}${alternativesRecipe(alternatives, 'ris_search_legislation', recipe)}`,
            ...(alternatives !== undefined && { alternatives_count: alternatives }),
          },
          ...(spelledOut !== undefined && { spelledOut }),
        };
      };
      const outcome = await resolveNorm(normTarget);
      if (!outcome.result.found && complete && normTarget.spacedF && normTarget.section) {
        ctx.signal.throwIfAborted();
        let retry: NormAttempt;
        try {
          const { spacedF: _spacedF, ...base } = normTarget;
          retry = await resolveNorm({ ...base, section: normTarget.section.slice(0, -1) });
        } catch (err: unknown) {
          if (!isRisFailure(err, ctx.signal)) throw err;
          return {
            ...outcome.result,
            guidance: `${outcome.result.guidance}${failurePhrase('The second reading of f as “and following”', err)}`,
          };
        }
        const note = spacedFNote(normTarget.section);
        return retry.result.found
          ? { ...retry.result, resolution_note: `${retry.result.resolution_note}${note}` }
          : { ...retry.result, guidance: `${retry.result.guidance}${note}` };
      }
      if (
        !outcome.result.found &&
        complete &&
        !outcome.lawFound &&
        normTarget.article !== undefined &&
        normTarget.sectionType === 'Paragraph' &&
        normTarget.section !== undefined
      ) {
        ctx.signal.throwIfAborted();
        const { article, ...baseTarget } = normTarget;
        const articleParse: NormParse = {
          ...baseTarget,
          section: article,
          sectionType: 'Artikel',
        };
        const articleParams: LegislationSearchParams & { readonly title: string } = {
          application,
          inForceAsOf: asOf,
          pageSize: RANKED_PAGE_SIZE,
          sectionFrom: article,
          sectionTo: article,
          sectionType: 'Artikel',
          title: normTarget.abbreviation,
          ...(stateHint !== undefined && { state: stateHint }),
        };
        let fallbackResult: RisSearchResult | null;
        try {
          fallbackResult = await runSearch(() =>
            getRisService().searchLegislation(articleParams, ctx, budget),
          );
        } catch (err: unknown) {
          if (!isRisFailure(err, ctx.signal)) throw err;
          return {
            ...outcome.result,
            guidance: `${outcome.result.guidance}${failurePhrase(`The fallback search for Art ${article} (section_type: 'Artikel')`, err)}`,
          };
        }
        if (fallbackResult === null) return outcome.result;
        const fallbackPair =
          resolveFederalAlias(normTarget.abbreviation) === undefined
            ? readLawPair(normTarget.abbreviation)
            : undefined;
        const fallbackPage = readNormPage(fallbackResult, articleParse, fallbackPair, stateHint);
        const fallbackHit = pickRanked(
          fallbackPage.candidates,
          normRank(articleParse, fallbackPair),
        );
        const sameLawHasParagraph =
          fallbackHit !== undefined &&
          fallbackResult.hits.some(
            (candidate) =>
              isSameLawHit(candidate, fallbackHit) &&
              (sectionLabelOf(candidate)?.includes('§') ?? false),
          );
        if (
          fallbackHit !== undefined &&
          sectionFit(sectionLabelOf(fallbackHit), articleParse) === 'exact' &&
          !sameLawHasParagraph
        ) {
          const alternatives = matchesBeyondFirst(fallbackResult.total);
          const lawPhrase = filedAsPhrase(fallbackHit, articleParse);
          const recipe = [
            `title: ${JSON.stringify(articleParams.title)}`,
            `section_from: ${JSON.stringify(article)}`,
            `section_to: ${JSON.stringify(article)}`,
            'section_type: Artikel',
            `in_force_as_of: ${JSON.stringify(asOf)}`,
            ...(articleParams.state !== undefined ? [`scope: ${articleParams.state}`] : []),
          ];
          ctx.log.info('Citation resolved', {
            application: articleParams.application,
            kind: route,
            total: fallbackResult.total,
          });
          return {
            found: true,
            kind: 'norm',
            record: toLegislationRecord(fallbackHit, articleParams.application),
            resolution_note: `Resolved via ris_search_legislation (${articleParams.application}) — title "${articleParams.title}", Art ${article}, in force ${asOf}. No match for § ${normTarget.section}, so § ${normTarget.section} was read as paragraph ${normTarget.section} of Art ${article}.${versionPhrase}${omittedProvisions(normTarget)}${lawPhrase}${alternativesRecipe(alternatives, 'ris_search_legislation', recipe)}`,
            ...(alternatives !== undefined && { alternatives_count: alternatives }),
          };
        }
        return {
          found: false,
          kind: 'norm',
          guidance: `${normGuidance(
            normTarget,
            asOf,
            stateHint,
            outcome.passedOver,
            outcome.spelledOut,
            undefined,
            sameLawHasParagraph ? 'guarded' : 'missed',
          )}${omittedProvisions(normTarget)}`,
        };
      }
      return outcome.result;
    }

    if (route === 'gazette') {
      const reading = parseGazette(citation, stateHint);
      // A gazette string's later cites are named on every answer, never searched (#106).
      const alsoCites = unresolvedProvision || othersPhrase(reading.others);
      // So is a state hint the organ's own Bundesland overrode.
      const hintNote = reading.status === 'parsed' ? overriddenHintPhrase(reading.parsed) : '';
      const miss = (guidance: string): LookupResult => ({
        found: false,
        kind: 'gazette',
        guidance: `${guidance}${hintNote}${alsoCites}`,
      });
      if (reading.status === 'unreadable') return miss(gazetteFormatGuidance(citation));
      if (reading.status === 'unread') return miss(unreadGazetteGuidance(reading.cite));
      const { parsed } = reading;
      if (parsed.needsState) return miss(gazetteGuidance(parsed));
      /*
       * Applications probed in order. A state citation predating that Bundesland's e-Recht
       * switch lives in the legacy Lgbl series rather than LgblAuth, and the switch year
       * differs per state — so the boundary is probed the way the case-number route probes
       * its candidate courts, not hardcoded.
       */
      const applications: GazetteApplication[] =
        parsed.legacyApplication === 'Lgbl' ? [parsed.application, 'Lgbl'] : [parsed.application];
      let resolved:
        | { application: GazetteApplication; hits: readonly RisHit[]; total: number }
        | undefined;
      let rejected = false;
      for (const application of applications) {
        const params: GazetteSearchParams = {
          application,
          number: parsed.number,
          ...(parsed.part !== undefined && { part: parsed.part }),
          ...(parsed.state !== undefined && { state: parsed.state }),
        };
        const result = await runSearch(() => getRisService().searchGazette(params, ctx, budget));
        if (!result) rejected = true;
        if (result && result.hits.length > 0) {
          resolved = { application, hits: result.hits, total: result.total };
          break;
        }
      }
      if (resolved === undefined)
        return miss(rejected ? rejectedFilter('gazette number') : gazetteGuidance(parsed));
      const {
        eligible,
        otherHits,
        others: otherSeries,
      } = splitBySeries(resolved.hits, parsed.series, parsed.number);
      const hit = pickRanked(eligible, (candidate) =>
        hitSeries(candidate) === parsed.series ? 0 : 1,
      );
      if (hit === undefined) {
        return miss(gazetteSeriesGuidance(parsed, resolved.application, otherSeries));
      }
      if (
        parsed.part === undefined &&
        (resolved.application === 'BgblAuth' || resolved.application === 'BgblPdf')
      ) {
        const parts = distinctGazetteParts(eligible);
        if (parts.length > 1) return miss(gazetteAmbiguityGuidance(parsed.number, parts));
      }
      // An entry of another gazette is a different document that shares the number, not an
      // alternative reading of this cite — it is named, and kept out of the count.
      const alternatives = matchesBeyondFirst(resolved.total - otherHits);
      const otherSeriesNote =
        otherSeries.length > 0
          ? ` Number "${parsed.number}" also names ${joinCites(otherSeries)}, ${otherSeriesPhrase(otherSeries)} — ${otherSeries.length === 1 ? 'not an alternative' : 'not alternatives'}.`
          : '';
      const partPhrase = parsed.part !== undefined ? `, part ${parsed.part.slice(-1)}` : '';
      /*
       * Both halves of the state recipe — a number alone reproduces nothing without the scope.
       * Only a state route carries a state, so a stray hint on a federal citation is never
       * reported as a filter that was applied.
       */
      const stateScope = parsed.state !== undefined ? `scope: ${parsed.state}` : undefined;
      const scopePhrase = stateScope !== undefined ? `, ${stateScope}` : '';
      const eraPhrase = resolved.application === 'Lgbl' ? ', state_era: legacy' : '';
      // A federal number routes ris_search_gazette to the same era tier by its year.
      const recipe = [
        `number: ${JSON.stringify(parsed.number)}`,
        ...(parsed.part !== undefined ? [`part: ${parsed.part}`] : []),
        ...(stateScope !== undefined ? [stateScope] : []),
        ...(resolved.application === 'Lgbl' ? ['state_era: legacy'] : []),
      ];
      ctx.log.info('Citation resolved', {
        application: resolved.application,
        kind: route,
        total: resolved.total,
      });
      return {
        found: true,
        kind: 'gazette',
        record: toGazetteRecord(hit, resolved.application),
        resolution_note: `Resolved via ris_search_gazette (${resolved.application}) — number "${parsed.number}"${partPhrase}${scopePhrase}${eraPhrase}.${hintNote}${otherSeriesNote}${alsoCites}${alternativesRecipe(alternatives, 'ris_search_gazette', recipe)}`,
        ...(alternatives !== undefined && { alternatives_count: alternatives }),
      };
    }

    // route === 'case_number'
    const rechtssatz = parseRechtssatzNumber(citation);
    if (rechtssatz !== null) {
      /*
       * The number names one Justiz headnote, so a court hint does not redirect it, as an ECLI's
       * mapped court segment outranks one. RIS honors Rechtssatznummer on Justiz only.
       */
      const result = await runSearch(() =>
        getRisService().searchCaseLaw(
          { court: 'justiz', rechtssatzNumber: rechtssatz.number },
          ctx,
          budget,
        ),
      );
      if (!result)
        return { found: false, kind: 'case_number', guidance: rejectedFilter('Rechtssatz number') };
      const hit = result.hits[0];
      if (hit === undefined) {
        return {
          found: false,
          kind: 'case_number',
          guidance: rechtssatzGuidance(rechtssatz.number),
        };
      }
      const application = courtApplication('justiz');
      const beisatzPhrase =
        rechtssatz.beisatz === undefined
          ? ''
          : ` The bracket ${rechtssatz.beisatz} was not searched: a T number counts a Beisatz added inside this Rechtssatz, not a document of its own.`;
      ctx.log.info('Citation resolved', { application, kind: route, total: result.total });
      return {
        found: true,
        kind: 'case_number',
        record: caseLawRecord(hit, application),
        resolution_note: `Resolved via ris_search_case_law (${application}) — Rechtssatznummer "${rechtssatz.number}".${beisatzPhrase}`,
      };
    }

    const ecli = parseEcli(citation);
    if (ecli !== null) {
      /*
       * RIS has no ECLI filter, so the quoted ECLI is searched as full text across both
       * document types. A mapped court segment is authoritative; the hint only stands in for
       * a segment this lookup does not map.
       */
      const court = ecli.status === 'austrian' ? (ecli.court ?? courtHint) : undefined;
      if (court === undefined) {
        return {
          found: false,
          kind: 'case_number',
          guidance: ecliParseGuidance(citation, ecli),
        };
      }
      const query = `"${citation}"`;
      const result = await runSearch(() =>
        getRisService().searchCaseLaw({ court, pageSize: RANKED_PAGE_SIZE, query }, ctx, budget),
      );
      if (!result) return { found: false, kind: 'case_number', guidance: rejectedFilter('ECLI') };
      const hit = pickRanked(result.hits, ecliRank(citation));
      if (hit === undefined) {
        return { found: false, kind: 'case_number', guidance: ecliGuidance(citation, court) };
      }
      const application = courtApplication(court);
      const alternatives = matchesBeyondFirst(result.total);
      ctx.log.info('Citation resolved', { application, kind: route, total: result.total });
      return {
        found: true,
        kind: 'case_number',
        record: caseLawRecord(hit, application),
        resolution_note: `Resolved via ris_search_case_law (${application}) — ECLI "${citation}".${alternativesRecipe(
          alternatives,
          'ris_search_case_law',
          [`court: ${court}`, `query: ${JSON.stringify(query)}`],
        )}`,
        ...(alternatives !== undefined && { alternatives_count: alternatives }),
      };
    }

    const prefixed = stripCourtPrefix(unlabelled);
    const cited = prefixed ? withoutCaseLabel(prefixed.caseNumber) : unlabelled;
    const candidates =
      courtHint !== undefined
        ? [courtHint]
        : prefixed !== null
          ? [prefixed.court]
          : matchCaseCourts(cited);
    if (candidates.length === 0) {
      return { found: false, kind: 'case_number', guidance: undetectedCourtGuidance(cited) };
    }
    /*
     * A VwGH number can carry what a citer writes after it (#113, #118): a Rechtssatz ordinal
     * ("RS 3") or paragraph number ("Rz 31") at the very end, and before that a decision kind
     * (`E`/`B`, optional `VS`) plus date ("2006/08/0319 E 19. Dezember 2007 RS 2", "Ra 2023/21/0101
     * B 09.02.2026"). Both are stripped off the end so the bare Geschäftszahl is searched in one
     * request; another court's number is searched as given, but for "ua" ("und andere") or a
     * full stop after it, which goes on every court (#136) — and here before the tail is read,
     * since each of its forms has to end the cite ("RS 3.").
     */
    const isVwgh = candidates.length === 1 && candidates[0] === 'vwgh';
    const unmarked = searchedCaseNumber(cited);
    const tail = isVwgh ? readVwghTail(unmarked) : undefined;
    const dated = tail?.caseNumber ?? unmarked;
    const decisionDate = isVwgh ? readVwghDecisionDate(dated) : undefined;
    const plainDate = decisionDate ? undefined : readCaseDate(dated, prefixed !== null);
    if (plainDate && !isRealCalendarDate(plainDate.date)) {
      return {
        found: false,
        kind: 'case_number',
        guidance: invalidDecisionDateGuidance(plainDate.caseNumber, plainDate.citedDate),
      };
    }
    if (decisionDate?.status === 'invalid_date') {
      return {
        found: false,
        kind: 'case_number',
        guidance: invalidDecisionDateGuidance(decisionDate.caseNumber, decisionDate.citedDate),
      };
    }
    const citedNumber =
      decisionDate?.caseNumber ?? plainDate?.caseNumber ?? tail?.caseNumber ?? cited;
    const caseNumber = searchedCaseNumber(citedNumber);
    if (!/\d/.test(caseNumber)) {
      return { found: false, kind: 'case_number', guidance: numberlessGuidance(citedNumber) };
    }
    const paragraphPhrase =
      tail?.kind === 'paragraph'
        ? ` The paragraph number ${tail.paragraph} was not searched: it points inside the decision text, not to a document of its own.`
        : '';
    const page = await findCaseNumber(
      caseNumber,
      candidates,
      (court, number) =>
        runSearch(() =>
          getRisService().searchCaseLaw(
            { caseNumber: number, court, pageSize: RANKED_PAGE_SIZE },
            ctx,
            budget,
          ),
        ),
      ctx.signal,
    );
    if (typeof page === 'string') return { found: false, kind: 'case_number', guidance: page };
    const { carried, match, result } = page;
    const application = courtApplication(page.court);
    const sheetNote = sheetlessPhrase(caseNumber, page.sheets);
    if (tail?.kind === 'ordinal' || decisionDate !== undefined || plainDate !== undefined) {
      /*
       * The bare Geschäftszahl is searched (no upstream date filter). When a date and
       * `E`/`B` kind were cited, narrow candidates by `decision_date` and `decision_kind` before
       * ranking or RS-ordinal selection so multi-decision Geschäftszahlen (`Ro 2019/22/0010`)
       * resolve the cited decision and headnote. For an ordinal, pick the Rechtssatz the decision
       * leads whose `Rechtssatznummer` is the ordinal (the ECLI runs a separate sequence and Vwgh
       * ignores a Rechtssatznummer parameter), returning one document with no alternatives_count.
       */
      const miss = (guidance: string): LookupResult => ({
        found: false,
        kind: 'case_number',
        guidance: `${guidance}${sheetNote}`,
      });
      let eligible = carried;
      let plainPhrase = '';
      if (plainDate) {
        const dates = new Set<string>();
        const matching = carried.filter((hit) => {
          const actual = datesForNumber(hit, page);
          for (const date of actual) dates.add(date);
          return actual.includes(plainDate.date);
        });
        if (matching.length) {
          eligible = matching;
          plainPhrase = `, matched to the decision on ${plainDate.date}`;
        } else if (dates.size) {
          const partial =
            result.total > result.hits.length ? ' Only the first page was checked.' : '';
          return miss(
            `No matching decision for '${page.caseNumber}' on ${plainDate.date} among the dates RIS returned: ${joinCites([...dates])}.${partial} Verify the date or cite the number alone.`,
          );
        } else {
          plainPhrase = `, date ${plainDate.date} not checked because RIS supplied no date for this number`;
        }
      }
      if (decisionDate !== undefined) {
        const dateMatched = carried.filter(
          (hit) =>
            hit.metadata.controller === 'Judikatur' &&
            hit.metadata.decisionDate === decisionDate.date,
        );
        if (dateMatched.length === 0) {
          return miss(
            vwghDateMismatchGuidance(
              page.caseNumber,
              decisionDate.date,
              distinctVwghDecisions(carried),
            ),
          );
        }
        eligible = dateMatched.filter(
          (hit) =>
            hit.metadata.controller === 'Judikatur' &&
            matchesVwghKind(decisionDate.kind, hit.metadata.decisionKind),
        );
        if (eligible.length === 0) {
          return miss(
            vwghKindMismatchGuidance(
              page.caseNumber,
              decisionDate.kind,
              decisionDate.date,
              distinctVwghKinds(dateMatched),
            ),
          );
        }
      }
      const decisionPhrase =
        decisionDate === undefined
          ? plainPhrase
          : `, matched to ${vwghKindName(decisionDate.kind)} on ${decisionDate.date}`;
      if (tail?.kind === 'ordinal') {
        /*
         * Two decisions can share a number but for the register word ("AW 94/06/0004"), each
         * numbering its Rechtssätze from 1, so once one carries the number as cited, the other's
         * ordinals are no answer.
         */
        const registerless = !eligible.some((hit) => match(hit)?.registerless === false);
        const headnotes = eligible.flatMap((hit) => {
          const carried = match(hit);
          return carried?.role === 'leads' &&
            carried.registerless === registerless &&
            hit.metadata.controller === 'Judikatur' &&
            hit.metadata.rechtssatzOrdinal !== undefined
            ? [{ hit, ordinal: hit.metadata.rechtssatzOrdinal }]
            : [];
        });
        const wanted = Number(tail.ordinal);
        const picked = headnotes.find(({ ordinal }) => Number(ordinal) === wanted);
        if (picked === undefined) {
          return miss(
            ordinalGuidance(
              page.caseNumber,
              tail.ordinal,
              headnotes.map(({ ordinal }) => ordinal),
              decisionDate?.date,
            ),
          );
        }
        ctx.log.info('Citation resolved', { application, kind: route, total: result.total });
        return {
          found: true,
          kind: 'case_number',
          record: caseLawRecord(picked.hit, application),
          resolution_note: `Resolved via ris_search_case_law (${application}) — Geschäftszahl "${page.caseNumber}"${decisionPhrase}, then the Rechtssatz whose rechtssatz_ordinal is ${picked.ordinal}.${sheetNote}`,
        };
      }
      const hit = pickRanked(eligible, caseNumberRank(match));
      if (hit === undefined) return miss(caseGuidance(page.caseNumber, candidates));
      const excludedHits = result.hits.length - eligible.length;
      const alternatives = matchesBeyondFirst(
        plainDate ? result.total : result.total - excludedHits,
      );
      const recipe = [
        `court: ${page.court}`,
        `case_number: ${JSON.stringify(page.caseNumber)}`,
        ...(decisionDate !== undefined
          ? [
              `decided_from: ${JSON.stringify(decisionDate.date)}`,
              `decided_to: ${JSON.stringify(decisionDate.date)}`,
            ]
          : []),
      ];
      ctx.log.info('Citation resolved', { application, kind: route, total: result.total });
      return {
        found: true,
        kind: 'case_number',
        record: caseLawRecord(hit, application),
        resolution_note: `Resolved via ris_search_case_law (${application}) — Geschäftszahl "${page.caseNumber}"${decisionPhrase}.${sheetNote}${paragraphPhrase}${alternativesRecipe(alternatives, 'ris_search_case_law', recipe)}`,
        ...(alternatives !== undefined && { alternatives_count: alternatives }),
      };
    }
    const hit = pickRanked(carried, caseNumberRank(match));
    if (hit === undefined) {
      return { found: false, kind: 'case_number', guidance: caseGuidance(caseNumber, candidates) };
    }
    const alternatives = matchesBeyondFirst(result.total);
    ctx.log.info('Citation resolved', { application, kind: route, total: result.total });
    return {
      found: true,
      kind: 'case_number',
      record: caseLawRecord(hit, application),
      resolution_note: `Resolved via ris_search_case_law (${application}) — Geschäftszahl "${page.caseNumber}".${sheetNote}${paragraphPhrase}${alternativesRecipe(
        alternatives,
        'ris_search_case_law',
        [`court: ${page.court}`, `case_number: ${JSON.stringify(page.caseNumber)}`],
      )}`,
      ...(alternatives !== undefined && { alternatives_count: alternatives }),
    };
  },

  // format() populates content[] — the markdown twin of structuredContent. Renders every
  // output field: found/kind/resolution_note, the resolved record, alternatives_count, and
  // the found: false guidance. The note and the guidance quote RIS and caller strings, so each
  // is escaped whole; neither holds intended Markdown.
  format: (result) => {
    const lines: string[] = [`**found**: ${result.found}`, `**kind**: ${result.kind}`];
    if (result.resolution_note !== undefined) {
      lines.push(`**resolution_note**: ${escapeMarkdownInline(result.resolution_note)}`);
    }
    if (result.record !== undefined) {
      lines.push(
        '',
        '### Resolved document',
        renderRecord(result.record as Readonly<Record<string, unknown>>),
      );
    }
    if (result.alternatives_count !== undefined) {
      lines.push('', `**alternatives_count**: ${result.alternatives_count}`);
    }
    if (result.guidance !== undefined) lines.push('', escapeMarkdownInline(result.guidance));
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
