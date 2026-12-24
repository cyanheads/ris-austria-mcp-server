/**
 * @fileoverview Geschäftszahl comparison: whether a case-law hit carries a cited case number, and
 * in which role. RIS matches a number by the words it is stored in, so a page it returns can hold
 * decisions that share one word with the cite (the chamber `W221`) or, when it dropped the cite as
 * unreadable, every decision of the court. This module decides which hits carry the number itself.
 * @module services/ris/case-number
 */

import type { RisHit } from './types.js';

/** GZ labels a Geschäftszahl. Some courts keep the label even in the indexed value. */
export function withoutCaseLabel(value: string): string {
  const trimmed = value.trimStart();
  const prefix = /^GZ(?:[:.]\s*|\s+)/i.exec(trimmed);
  if (!prefix) return value;
  const number = trimmed.slice(prefix[0].length);
  return /\d/.test(number) ? number : value;
}

/**
 * "und andere" as courts print it after a number: `ua`, `u.a.`, `u. a.`, and `uva` ("und viele
 * andere"). Anchored on the number's last digit or check letter ("179/02f ua"), so the VfGH
 * register `UA` ("UA1/2021") is never read as one.
 */
const AND_OTHERS = /(?<=\d[a-z]?)\s*u\.?\s?(?:v\.?\s?)?a\b\.?/gi;

/**
 * What joins several numbers in one value: "V77/2025 (V77/2025-9)", "B1614/94 - B2688/94",
 * "4 Ob 28/01y = 6 Ob 16/01y", "… und …", "… bis …", "LVwG-3/310 u 311/13-2016"; `splitAtSpaces`
 * reads numbers joined by a space alone. The marks are the ones RIS reads as a gap. The UBAS
 * files a decision under its number, a spaced dash, and the deciding division ("201.659/0 -
 * VII/19/98"), so a Roman numeral with its slash after the dash goes with the separator: the
 * division is no number, and decisions share it. "u" joins only in lower case and straight
 * behind a number or its companion: elsewhere it is the VfGH register `U` ("U 525/09, U 429/10").
 * Run on single spaces, since a whitespace quantifier would rescan a long run from each position
 * in it.
 */
const JOINT =
  / [-–] [IVXivx]+\/[\d/]+| [Uu][Nn][Dd] | [Bb][Ii][Ss] |(?<=[A-Za-z\d)]) u | [-–] |[(),;:=]/;

/** A number behind its register word: "Ra 2026/03/0027", "W221 1436056-1", "B-GBK I/135/14". */
const REGISTER_LED = /^[^\s/]+ (.+)$/;
/**
 * Digits joined by "/" or "-", a letter after the first allowed ("138c/14"): what a word has to
 * carry to be a number by itself, without a register.
 */
const JOINED_DIGITS = /\d[a-z]? ?[/-] ?\d/i;

/**
 * The numbers a part joins by a space alone: "4/26-1/1996 20/229-1/1996", "3Ob579/77 -3Ob584/77".
 * Two words that are each a number by themselves are two numbers, and the words between them open
 * the second ("US 2A/2005/13-11 US 2A/2005/13-9"). A space inside one number mostly joins nothing,
 * since the word on one side of it is no number: "W221 1436056-1", "95/8 -DOK/05", "KUVS- 854/5/93".
 * Where both sides are, as in a number a line break wrapped ("VGW-001/010/ 24511/2014"), only a
 * comparison can tell, so `storedNumbers` and `matchCaseNumber` read the part as one number too.
 */
function splitAtSpaces(part: string): string[] {
  const parts = part.split(' ');
  const numbers: string[] = [];
  let start = 0;
  let end = 0;
  for (const [index, word] of parts.entries()) {
    if (!JOINED_DIGITS.test(word)) continue;
    if (end > 0) {
      numbers.push(parts.slice(start, end).join(' '));
      start = end;
    }
    end = index + 1;
  }
  return [...numbers, parts.slice(start).join(' ')];
}

/** What stands between the joints of a value, as written; a part without a digit is no number. */
function splitAtJoints(value: string): string[] {
  return value
    .replace(AND_OTHERS, '')
    .replace(/\s+/g, ' ')
    .split(JOINT)
    .map((part) => part.trim())
    .filter((part) => /\d/.test(part));
}

/** The numbers one value joins, as written. */
function splitNumbers(value: string): string[] {
  return splitAtJoints(value).flatMap(splitAtSpaces);
}

/**
 * The numbers a stored value joins, with the two other ways a cite writes one: several joined by a
 * space run together, and a number without the remark after its last digit ("US 2A/2005/13-9
 * ursprünglicher Bescheid").
 */
function storedNumbers(stored: string): string[] {
  return splitAtJoints(stored).flatMap((part) => [
    part,
    ...splitAtSpaces(part).flatMap((number) => [number, ...(/^.*\d\S*/.exec(number) ?? [])]),
  ]);
}

/**
 * One number as compared: case and whitespace ignored, and every run of punctuation one
 * separator, none at either end. RIS reads "E3174.2026" and "E3174-2026" as "E3174/2026" too.
 */
function comparable(number: string): string {
  return number
    .replace(/\s+/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, '/')
    .replace(/^\/|\/$/g, '')
    .toLowerCase();
}

/** The forms a stored value can be cited by: each number it joins, or the value whole. */
function fullForms(stored: string): string[] {
  return [stored.replace(AND_OTHERS, ''), ...storedNumbers(stored)].map(comparable);
}

/** The same numbers cited without the register word they open with. */
function registerlessForms(stored: string): string[] {
  return storedNumbers(stored).flatMap((number) => {
    const rest = REGISTER_LED.exec(number)?.[1];
    return rest !== undefined && JOINED_DIGITS.test(rest) ? [comparable(rest)] : [];
  });
}

/** A value's words as compared, without the "ua" after a number. */
function words(value: string): Set<string> {
  const compared = value
    .replace(AND_OTHERS, '')
    .split(/[\s(),;:=]+/)
    .map(comparable);
  return new Set(compared.filter((word) => word !== ''));
}

/** The words of each number a stored value can be cited by that lie whole within the cite's. */
function wordsWithin(stored: string, cited: ReadonlySet<string>): string[] {
  return [stored, ...splitNumbers(stored)].flatMap((number) => {
    const own = [...words(number)];
    return own.every((word) => cited.has(word)) ? own : [];
  });
}

/**
 * The marks RIS finds nothing for when a number ends in one, such as a sentence's full stop; it
 * ignores the others (",", ";", ":", "!"). The lookbehind starts the run at its first mark only.
 */
const TRAILING_MARKS = /(?<![\s.?/-])[\s.?/-]+$/;

/**
 * The number to search RIS for: the cite without the "ua" after any of its numbers and without a
 * closing mark RIS trips over. RIS finds "E3174/2026 ua" under "E3174/2026" and nothing under
 * "E3174/2026 u.a." or "E3174/2026.", nor a number stored without "ua" under one cited with it.
 */
export function searchedCaseNumber(caseNumber: string): string {
  return caseNumber.replace(AND_OTHERS, '').replace(TRAILING_MARKS, '');
}

/**
 * The spaces a court prints beside a sheet number's mark ("1436056-1/ 5E"). Read only where the
 * sheet number ends the cite or stands before a mark, since a spaced dash also joins two numbers
 * ("4 Ob 28/01y - 6 Ob 16/01y").
 */
const SPACED_SHEET = / ?([-–/]) ?(?=[1-9]\d{0,2}[a-z]? ?(?:[(),;:=]|$))/gi;

/**
 * A sheet number (Ordnungsnummer) at the end of a word: "-5", "/5E", "–16". Three digits at most
 * and no leading zero, so neither a four-digit year nor the end of "E 301/18/2026.019/006" is one.
 */
const SHEET_NUMBER = /^(.+)([-–/][1-9]\d{0,2}[a-z]?)$/i;
/** Two bare digits behind a slash: the year of most numbers without a four-digit one ("30.7-26/99"). */
const SHORT_YEAR = /^\/\d\d$/;
/** A number with its year in four digits, or a BVwG number, which carries none ("1436056-1"). */
const YEAR_SETTLED = /(?<!\d)(?:19|20)\d\d(?!\d)|\d{6}-\d+$/;

/** A case number without the sheet numbers it carried. */
export interface SheetlessNumber {
  readonly number: string;
  /** The parts left off, as cited, one per number that carried one. */
  readonly sheets: readonly string[];
}

/**
 * Leave off the sheet number the administrative courts and the VfGH write after a case number when
 * they cite or serve a decision: "Ra 2026/03/0027-5", "W221 1436056-1/5E", and each number of a
 * joined cite. RIS files most decisions without it, but not all ("V45/2025-7"), so the number as
 * written is searched first. `undefined` when no word carries one: what stands before it has to be
 * a number by itself, which keeps "1436056-1" and "VKS-3664/06" whole.
 */
export function withoutSheetNumbers(caseNumber: string): SheetlessNumber | undefined {
  const sheets: string[] = [];
  const number = caseNumber
    .replace(/\s+/g, ' ')
    .replace(SPACED_SHEET, '$1')
    .replace(/[^\s(),;:=]+/g, (word) => {
      const [, head = '', sheet = ''] = SHEET_NUMBER.exec(word) ?? [];
      if (!JOINED_DIGITS.test(head)) return word;
      if (SHORT_YEAR.test(sheet) && !YEAR_SETTLED.test(head)) return word;
      sheets.push(sheet);
      return head;
    });
  return sheets.length === 0 ? undefined : { number, sheets };
}

/** How a hit carries the cited number. */
export interface CaseNumberMatch {
  /**
   * Position of the match, lowest first: a number carried as cited before one carried behind a
   * register word the cite omits, and within each a decision, a headnote it leads, then a
   * headnote listing it.
   */
  readonly rank: number;
  /** The cite omits the register word the stored number opens with ("2026/03/0027"). */
  readonly registerless: boolean;
  /**
   * `decision`: the document is the decision, or carries no document type (GBK, UPTS). `leads`: a
   * Rechtssatz whose first value carries the number, so it was written for that decision.
   * `lists`: a Rechtssatz written for another decision that lists the number after it.
   */
  readonly role: 'decision' | 'leads' | 'lists';
}

const ROLE_RANK = { decision: 0, leads: 1, lists: 2 } as const satisfies Record<
  CaseNumberMatch['role'],
  number
>;

/**
 * Read a cited case number once, and match hits against it. A cite joining several numbers needs
 * every one of them; `undefined` means the hit does not carry what was cited. RIS finds a number
 * by its words, wherever they stand, so a cite also matches when its words are those of whole
 * stored numbers, in any order and joint: "1436056-1 W221", "4Ob28/01y 6Ob16/01y".
 */
export function matchCaseNumber(citation: string): (hit: RisHit) => CaseNumberMatch | undefined {
  const cited = withoutCaseLabel(citation);
  // Each part of the cite as one number, with the numbers its spaces may join instead.
  const parts = [
    ...new Map(
      splitAtJoints(cited).map((part) => [
        comparable(part),
        [...new Set(splitAtSpaces(part).map(comparable))],
      ]),
    ),
  ];
  const citedForms = new Set(parts.flat(2));
  const citedWords = words(cited);
  const carriedIn = (forms: ReadonlySet<string>) =>
    parts.every(([whole, joined]) => forms.has(whole) || joined.every((form) => forms.has(form)));
  return ({ metadata }) => {
    if (parts.length === 0) return;
    if (metadata.controller !== 'Judikatur' && metadata.controller !== 'Sonstige') return;
    const caseNumbers = metadata.caseNumbers.map(withoutCaseLabel);
    const [lead = ''] = caseNumbers;
    const matched = (registerless: boolean, leads: boolean): CaseNumberMatch => {
      const role =
        metadata.controller === 'Sonstige' || metadata.decisionDocumentType !== 'Rechtssatz'
          ? 'decision'
          : leads
            ? 'leads'
            : 'lists';
      return { rank: ROLE_RANK[role] + (registerless ? 3 : 0), registerless, role };
    };
    const inLead = (forms: readonly string[]) => forms.some((form) => citedForms.has(form));

    const forms = new Set(caseNumbers.flatMap(fullForms));
    // A copy with whitespace removed can also carry the label joined to the number.
    for (const [index, raw] of metadata.caseNumbers.entries()) {
      if (raw !== caseNumbers[index]) forms.add(comparable(raw));
    }
    if (carriedIn(forms)) return matched(false, inLead(fullForms(lead)));
    for (const form of caseNumbers.flatMap(registerlessForms)) forms.add(form);
    if (carriedIn(forms)) {
      return matched(true, inLead([...fullForms(lead), ...registerlessForms(lead)]));
    }
    const covered = new Set(caseNumbers.flatMap((stored) => wordsWithin(stored, citedWords)));
    if (covered.size < citedWords.size) return;
    return matched(false, wordsWithin(lead, citedWords).length > 0);
  };
}
