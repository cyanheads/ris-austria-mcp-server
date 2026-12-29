/**
 * @fileoverview Linear-time normalization for spelled-out Austrian gazette citations and RIS
 * screen-reader (`sr-only`) gazette expansions ("Bundesgesetzblatt Teil eins, Nr. 165 aus 1999",
 * "Landesgesetzblatt Nr. 40 aus 2026", "Bundesgesetzblatt römisch zwei. Nr. 261 aus 2010",
 * "RGBl. Nr. 189 aus 1902", "LGBl. für Wien Nr. 39 aus 1987"). Rewrites only spans carrying a
 * real number/year pair so law titles naming a gazette without one ("Bundesgesetzblattgesetz",
 * "Bundesgesetz über das Bundesgesetzblatt 2004", "Index zum Landesgesetzblatt für Tirol") stay
 * untouched.
 * @module services/ris/spelled-gazette
 */

/** Full German gazette names: hyphen-free lowercase key, regex source, and canonical short prefix. */
const FULL_ORGANS: readonly (readonly [key: string, pattern: string, prefix: string])[] = [
  ['bundesgesetzblatt', 'Bundesgesetzblatt', 'BGBl.'],
  ['landesgesetzblatt', 'Landesgesetzblatt', 'LGBl.'],
  ['reichsgesetzblatt', 'Reichs-?gesetz-?blatt', 'RGBl.'],
  ['staatsgesetzblatt', 'Staatsgesetzblatt', 'StGBl.'],
];

/** Full German gazette names mapped hyphen-free lowercase → canonical short prefix. */
const FULL_ORGAN = new Map<string, string>(FULL_ORGANS.map(([key, , prefix]) => [key, prefix]));

const FULL_ORGAN_PATTERN = FULL_ORGANS.map(([, pattern]) => pattern).join('|');

/**
 * Any supported gazette organ (full or abbreviated) or unsupported `dRGBl.` at a letter boundary.
 * Lookahead precedes the optional dot so compact forms ("BGBl.I", "LGBl.Nr.") match while law
 * titles ("Bundesgesetzblattgesetz", "BGBlG") do not.
 */
const ORGAN_HEAD = new RegExp(
  String.raw`(?<![A-Za-zÄÖÜäöüß])(?:(?<full>${FULL_ORGAN_PATTERN})|(?<abbr>dRGBl|BGB[lI]|RGBl|StGBl|LGBl(?:Bgld|Ktn|NÖ|OÖ|Sbg|Stmk|Tir|Vbg|W)?|GBl[ÖO]))(?![A-Za-zÄÖÜäöüß])\.?`,
  'gi',
);

/** Bounded Bundesland qualifier after plain LGBl./Landesgesetzblatt ("für Wien", "für Tirol"). */
const STATE_QUALIFIER_AT =
  /\s+für(?:\s+(?:das(?:\s+Land)?|die))?\s+(?:Burgenland|Kärnten|Kaernten|Niederösterreich|Niederoesterreich|Oberösterreich|Oberoesterreich|Salzburg|Steiermark|Tirol|Vorarlberg|Wien)(?![A-Za-zÄÖÜäöüß])/iy;

/** Spelled-out BGBl./dRGBl. part ("Teil eins|zwei|drei|1|2|3|I|II|III", "römisch eins|zwei|drei"). */
const PART_WORD_AT =
  /(?:Teil|r(?:ö|oe)misch)\s+(?:(?<p3>drei|3|III)|(?<p2>zwei|2|II)|(?<p1>eins|1|I))(?![A-Za-zÄÖÜäöüß0-9])\.?/iy;

/** Plain Roman part directly after BGBl./dRGBl. ("I", "II", "III"). */
const ROMAN_PART_AT = /(III|II|I)(?![A-Za-zÄÖÜäöüß0-9])\.?/iy;

/** Page marker in dRGBl. cites ("dRGBl. römisch eins S 807 aus 1938"). */
const PAGE_S_AT = /S\.?\s+/y;

/** Issue-number label ("Nr.", "Nr", "Nummer"). */
const NR_LABEL_AT = /(?:(?<nummer>Nummer)|Nr)(?![A-Za-zÄÖÜäöüß0-9])\.?/iy;

/** Spelled-out `<number> aus <yyyy>` pair (RIS screen-reader expansion of `<number>/<yyyy>`). */
const AUS_PAIR_AT = /(eins|\d+)\s+aus\s+(\d{4})(?![\d/])/iy;

/** Slash `<A>/<B>` pair (number/year or year/number). */
const SLASH_PAIR_AT = /(\d+)\s*\/\s*(\d+)(?!\d)/y;

/** Year-before-Nr./Nummer pair ("1999 Nr. 165", "1999, Nummer 165"). */
const YEAR_NR_AT = /(\d{4})(?:,\s*|\s+)(?:(?<nummer>Nummer)|Nr\.?)(?:\.\s*|\s+)(\d+)(?!\d)/iy;

const WHITESPACE_CHAR = /\s/;

function isSpace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || WHITESPACE_CHAR.test(ch);
}

function skipSpaces(s: string, at: number): number {
  let i = at;
  while (i < s.length && isSpace(s.charAt(i))) i++;
  return i;
}

function skipSpacesAndCommas(s: string, at: number): number {
  let i = at;
  while (i < s.length) {
    const ch = s.charAt(i);
    if (ch !== ',' && !isSpace(ch)) break;
    i++;
  }
  return i;
}

function nearestNonSpace(s: string, index: number, step: -1 | 1): string | undefined {
  for (let i = index; i >= 0 && i < s.length; i += step) {
    const ch = s.charAt(i);
    if (!isSpace(ch)) return ch;
  }
  return undefined;
}

function isGazetteYear(digits: string, maxYear = Number.POSITIVE_INFINITY): boolean {
  if (digits.length !== 4) return false;
  const year = Number.parseInt(digits, 10);
  return year >= 1848 && year <= maxYear;
}

function sticky(pattern: RegExp, s: string, at: number): RegExpExecArray | null {
  pattern.lastIndex = at;
  return pattern.exec(s);
}

interface OrganInfo {
  readonly allowsPageS?: boolean;
  readonly allowsPart?: boolean;
  readonly allowsStateQualifier?: boolean;
  readonly prefix: string;
}

const ABBR_ORGAN = new Map<string, OrganInfo>([
  ['bgbl', { allowsPart: true, prefix: 'BGBl.' }],
  ['bgbi', { allowsPart: true, prefix: 'BGBl.' }],
  ['drgbl', { allowsPageS: true, allowsPart: true, prefix: 'dRGBl.' }],
  ['rgbl', { prefix: 'RGBl.' }],
  ['stgbl', { prefix: 'StGBl.' }],
  ['lgbl', { allowsStateQualifier: true, prefix: 'LGBl.' }],
  ['gblö', { prefix: 'GBlÖ' }],
  ['gblo', { prefix: 'GBlÖ' }],
]);

function organInfo(head: RegExpExecArray): OrganInfo {
  const fullWord = head.groups?.full;
  if (fullWord !== undefined) {
    const prefix = FULL_ORGAN.get(fullWord.toLowerCase().replaceAll('-', ''));
    if (prefix === undefined) {
      throw new Error(`Unmapped full gazette organ: ${fullWord}`);
    }
    return {
      allowsPart: prefix === 'BGBl.',
      allowsStateQualifier: prefix === 'LGBl.',
      prefix,
    };
  }
  const abbr = head.groups?.abbr ?? head[0];
  // State-suffixed organ ("LGBlNÖ", "LGBlBgld."): preserve exact spelling.
  return ABBR_ORGAN.get(abbr.toLowerCase()) ?? { prefix: head[0] };
}

/**
 * Normalize spelled-out and RIS screen-reader gazette citations into their short canonical forms
 * in a single linear pass. Already-short slash or year-before-Nr. citations are returned unchanged.
 *
 * @param currentYear - Four-digit current year in Austria for validating year-first gazette pairs.
 */
export function normalizeSpelledGazettes(text: string, currentYear: number): string {
  ORGAN_HEAD.lastIndex = 0;
  let head = ORGAN_HEAD.exec(text);
  if (head === null) return text;

  const out: string[] = [];
  let cursor = 0;

  while (head !== null) {
    const organStart = head.index;
    const organEnd = organStart + head[0].length;
    const { allowsPageS, allowsPart, allowsStateQualifier, prefix } = organInfo(head);
    let changed = head.groups?.full !== undefined;

    let pos = organEnd;
    let qualifier = '';
    if (allowsStateQualifier) {
      const q = sticky(STATE_QUALIFIER_AT, text, pos);
      if (q !== null) {
        qualifier = q[0].replace(/\s+/g, ' ');
        pos = STATE_QUALIFIER_AT.lastIndex;
      }
    }

    pos = skipSpacesAndCommas(text, pos);

    let part: string | undefined;
    if (allowsPart) {
      const partWord = sticky(PART_WORD_AT, text, pos);
      if (partWord !== null) {
        part =
          partWord.groups?.p3 !== undefined
            ? 'III'
            : partWord.groups?.p2 !== undefined
              ? 'II'
              : 'I';
        changed = true;
        pos = skipSpacesAndCommas(text, PART_WORD_AT.lastIndex);
      } else {
        const roman = sticky(ROMAN_PART_AT, text, pos);
        if (roman?.[1] !== undefined) {
          part = roman[1].toUpperCase();
          pos = skipSpacesAndCommas(text, ROMAN_PART_AT.lastIndex);
        }
      }
    }

    let hasPageS = false;
    if (allowsPageS && sticky(PAGE_S_AT, text, pos) !== null) {
      hasPageS = true;
      pos = PAGE_S_AT.lastIndex;
    }

    let hasNr = false;
    const nrLabel = sticky(NR_LABEL_AT, text, pos);
    if (nrLabel !== null) {
      hasNr = true;
      if (nrLabel.groups?.nummer !== undefined) changed = true;
      pos = skipSpaces(text, NR_LABEL_AT.lastIndex);
    }

    let number: string | undefined;
    let matchEnd = pos;

    if (nearestNonSpace(text, pos - 1, -1) !== '/') {
      const aus = sticky(AUS_PAIR_AT, text, pos);
      if (aus?.[1] !== undefined && aus[2] !== undefined && isGazetteYear(aus[2])) {
        const issue = aus[1].toLowerCase() === 'eins' ? '1' : aus[1];
        number = `${issue}/${aus[2]}`;
        changed = true;
        matchEnd = AUS_PAIR_AT.lastIndex;
      } else {
        const slash = sticky(SLASH_PAIR_AT, text, pos);
        if (
          slash?.[1] !== undefined &&
          slash[2] !== undefined &&
          nearestNonSpace(text, SLASH_PAIR_AT.lastIndex, 1) !== '/'
        ) {
          if (isGazetteYear(slash[2])) {
            number = `${slash[1]}/${slash[2]}`;
            matchEnd = SLASH_PAIR_AT.lastIndex;
          } else if (isGazetteYear(slash[1], currentYear)) {
            number = `${slash[2]}/${slash[1]}`;
            matchEnd = SLASH_PAIR_AT.lastIndex;
          }
        } else if (!hasNr) {
          const yearNr = sticky(YEAR_NR_AT, text, pos);
          if (
            yearNr?.[1] !== undefined &&
            yearNr[3] !== undefined &&
            isGazetteYear(yearNr[1], currentYear) &&
            nearestNonSpace(text, YEAR_NR_AT.lastIndex, 1) !== '/'
          ) {
            if (yearNr.groups?.nummer !== undefined) changed = true;
            hasNr = true;
            number = `${yearNr[3]}/${yearNr[1]}`;
            matchEnd = YEAR_NR_AT.lastIndex;
          }
        }
      }
    }

    if (number !== undefined && changed) {
      const parts = [prefix + qualifier];
      if (part !== undefined) parts.push(part);
      if (hasPageS) parts.push('S');
      if (hasNr) parts.push('Nr.');
      parts.push(number);
      out.push(text.slice(cursor, organStart), parts.join(' '));
      cursor = matchEnd;
      ORGAN_HEAD.lastIndex = matchEnd;
    } else {
      // Nothing consumed between organEnd and pos can start another organ head, so advancing
      // lastIndex keeps repeated separators and non-matching prefixes strictly linear.
      ORGAN_HEAD.lastIndex = Math.max(organEnd, pos);
    }

    head = ORGAN_HEAD.exec(text);
  }

  if (cursor === 0) return text;
  out.push(text.slice(cursor));
  return out.join('');
}
