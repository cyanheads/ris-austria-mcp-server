/**
 * @fileoverview Geschäftszahl comparison: whether a case-law hit carries a cited case number, and
 * in which role. RIS matches a number by the words it is stored in, so a page it returns can hold
 * decisions that share one word with the cite (the chamber `W221`) or, when it dropped the cite as
 * unreadable, every decision of the court. This module decides which hits carry the number itself.
 * @module services/ris/case-number
 */

import type { RisHit } from './types.js';

/**
 * "und andere" as courts print it after a number: `ua`, `u.a.`, `u. a.`, and `uva` ("und viele
 * andere"). Anchored on the number's last digit or check letter ("179/02f ua"), so the VfGH
 * register `UA` ("UA1/2021") is never read as one.
 */
const AND_OTHERS = /(?<=\d[a-z]?)\s*u\.?\s?(?:v\.?\s?)?a\b\.?/gi;

/**
 * What joins several numbers in one value: "V77/2025 (V77/2025-9)", "B1614/94 - B2688/94",
 * "4 Ob 28/01y = 6 Ob 16/01y", "… und …". The marks are the ones RIS reads as a gap. The UBAS
 * files a decision under its number, a spaced dash, and the deciding division ("201.659/0 -
 * VII/19/98"), so a Roman numeral with its slash after the dash goes with the separator: the
 * division is no number, and decisions share it. Run on single spaces, since a whitespace
 * quantifier would rescan a long run from each position in it.
 */
const JOINT = / [-–] [IVX]+\/[\d/]+| und | [-–] |[(),;:=]/i;

/** A number behind its register word: "Ra 2026/03/0027", "W221 1436056-1", "B-GBK I/135/14". */
const REGISTER_LED = /^[^\s/]+ (.+)$/;
/**
 * Digits joined by "/" or "-", a letter after the first allowed ("138c/14"): what the rest has to
 * carry to be a number without its register.
 */
const JOINED_DIGITS = /\d[a-z]? ?[/-] ?\d/i;

/** The numbers one value joins, as written; a part without a digit is none. */
function splitNumbers(value: string): string[] {
  return value
    .replace(AND_OTHERS, '')
    .replace(/\s+/g, ' ')
    .split(JOINT)
    .map((part) => part.trim())
    .filter((part) => /\d/.test(part));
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
  return [stored.replace(AND_OTHERS, ''), ...splitNumbers(stored)].map(comparable);
}

/** The same numbers cited without the register word they open with. */
function registerlessForms(stored: string): string[] {
  return splitNumbers(stored).flatMap((number) => {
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
export function matchCaseNumber(cited: string): (hit: RisHit) => CaseNumberMatch | undefined {
  const numbers = [...new Set(splitNumbers(cited).map(comparable))];
  const citedWords = words(cited);
  return ({ metadata }) => {
    if (numbers.length === 0) return;
    if (metadata.controller !== 'Judikatur' && metadata.controller !== 'Sonstige') return;
    const { caseNumbers } = metadata;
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
    const inLead = (forms: readonly string[]) => forms.some((form) => numbers.includes(form));

    const forms = new Set(caseNumbers.flatMap(fullForms));
    if (numbers.every((number) => forms.has(number)))
      return matched(false, inLead(fullForms(lead)));
    for (const form of caseNumbers.flatMap(registerlessForms)) forms.add(form);
    if (numbers.every((number) => forms.has(number))) {
      return matched(true, inLead([...fullForms(lead), ...registerlessForms(lead)]));
    }
    const covered = new Set(caseNumbers.flatMap((stored) => wordsWithin(stored, citedWords)));
    if (covered.size < citedWords.size) return;
    return matched(false, wordsWithin(lead, citedWords).length > 0);
  };
}
