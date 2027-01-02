/**
 * @fileoverview Reads a law name the courts shorten ("PrivatstiftungsG", "Krnt JagdG 2000") into
 * the title RIS files the law under, and tells whether a law a title search returned is the one
 * named. `Titel` matches anywhere in a title, so a search for "Aufenthaltsgesetz" returns the
 * Niederlassungs- und Aufenthaltsgesetz: only the comparison here makes a hit the cited law.
 * Grounded in 430 names from case-law `Normen` and some 1,800 federal and state titles
 * (2026-12-15).
 * @module services/ris/law-title
 */

import { dropClosingMarks } from './closing-marks.js';
import { RIS_STATES } from './reference/states.js';
import type { RisStateCode } from './request-builder.js';
import { CANONICAL_ROMAN, ROMAN_ARTIKEL_NUMBER } from './sub-provisions.js';

/** A shortened law name, spelled out. */
export interface ShortLawName {
  /** The name spelled out, without state marker and year ("Jagdgesetz"). */
  readonly full: string;
  /** The name as cited, without state marker and year ("JagdG"). */
  readonly short: string;
  /** The state a marker on the name selects ("Krnt" → `kaernten`). */
  readonly state?: RisStateCode;
  /** The cited year, four digits. */
  readonly year?: string;
}

/** The fields of a consolidated-law hit that name its law. */
interface LawFields {
  readonly abbreviation?: string | undefined;
  readonly originalGazetteNumber?: string | undefined;
  readonly shortTitle?: string | undefined;
}

/** A hit that is the cited law. */
export interface ShortLawMatch {
  /**
   * The name it matched under, with the cited year the law carries ("Jagdgesetz 2000"; "NSchG
   * 2000") and without one it does not ("Notariatsordnung" for "NotariatsO 1945").
   */
  readonly readAs: string;
  /**
   * How the cited year bears on it, best first: 0 the law carries it (or neither has one), 1 the
   * law carries a year the cite omits, 2 the law carries none and was promulgated no later.
   */
  readonly yearRank: 0 | 1 | 2;
}

/**
 * How a Bundesland is written in a law's name. `markers` are the abbreviations courts put before
 * or after a name, which RIS also puts before titles and abbreviations ("Stmk. BauG").
 * `adjective` is a regex source for the spelled-out form RIS titles carry, and `letter` one for
 * the initial some states prefix to an abbreviation ("K-JG", "S.LSG").
 */
interface StateWords {
  readonly adjective: string;
  readonly letter?: string;
  readonly markers: readonly string[];
}

const STATE_WORDS: Readonly<Record<RisStateCode, StateWords>> = {
  burgenland: { adjective: 'burgenländische[rs]?', markers: ['bgld'] },
  kaernten: { adjective: 'kärntner', letter: 'k-', markers: ['krnt', 'ktn'] },
  niederoesterreich: { adjective: 'niederösterreichische[rs]?', markers: ['nö'] },
  oberoesterreich: { adjective: 'oberösterreichische[rs]?', markers: ['oö'] },
  salzburg: { adjective: 'salzburger', letter: String.raw`s\. ?`, markers: ['sbg', 'slbg'] },
  steiermark: { adjective: 'stei(?:ermärk|r)ische[rs]?', markers: ['stmk'] },
  tirol: { adjective: 'tiroler', markers: ['tir'] },
  vorarlberg: { adjective: 'vorarlberger', markers: ['vlbg', 'vbg'] },
  wien: { adjective: 'wiener', letter: 'w-', markers: ['wr'] },
};

const STATE_BY_MARKER = new Map<string, RisStateCode>(
  RIS_STATES.flatMap(({ code }) => STATE_WORDS[code].markers.map((marker) => [marker, code])),
);

/**
 * The state's name where a title or abbreviation of its law carries it: in front, after an
 * ordinal if there is one ("Kärntner …", "2. Salzburger …", "NÖ …", "K-JG"), or at the end ("…,
 * Tiroler", "… für Wien", "… Wien").
 */
const STATE_IN_TITLE = new Map<RisStateCode, { readonly end: RegExp; readonly start: RegExp }>(
  RIS_STATES.map(({ code, name }) => {
    const { adjective, letter, markers } = STATE_WORDS[code];
    const words = `(?:${adjective}|(?:${markers.join('|')})\\.?) `;
    return [
      code,
      {
        end: new RegExp(`(?:, (?:${adjective})|(?: für)? ${name})$`, 'i'),
        start: new RegExp(`^(\\d+\\. )?(?:${letter ? `${words}|${letter}` : words})`, 'i'),
      },
    ];
  }),
);

/** What each shortened ending stands for. */
const ENDINGS = {
  G: 'gesetz',
  O: 'ordnung',
  OG: 'ordnungsgesetz',
  V: 'verordnung',
  VO: 'verordnung',
} as const;

/**
 * A shortened word or hyphen part: a lowercase letter, then an ending nothing but punctuation or
 * a space follows. An abbreviation in capitals ("MRG", "StVG") has no lowercase letter there.
 */
const SHORTENED_PART = /(?<=[a-zäöüß])(?:VO|OG|G|O|V)(?![\p{L}\d])/gu;

/** A gazette or EU act number ("BGBl II 86/2022", "(EU) 1169/2011") — no part of a law's name. */
const ACT_NUMBER = /\d ?\/ ?\d/;

/**
 * Longest name read. The longest in the sampled case law runs to 147 characters, and a state
 * search sends the name twice in a query string RIS refuses past 2,048 characters.
 */
const MAX_NAME_LENGTH = 200;

/** The year of an original gazette number ("2013" from "33/2013"); undefined for any other shape. */
export function originalGazetteYear(number: string | undefined): number | undefined {
  // RIS files some state numbers with a trailing space ("71/2004 ").
  const trimmed = number?.trimEnd();
  if (trimmed === undefined || trimmed.charAt(trimmed.length - 5) !== '/') return;
  const year = trimmed.slice(-4);
  return /^\d{4}$/.test(year) ? Number(year) : undefined;
}

/** An abbreviation split from a trailing year ("alvg" and "1977" from "alvg 1977"). */
export function splitTrailingYear(
  abbreviation: string,
): { base: string; year: string } | undefined {
  const year = abbreviation.slice(-4);
  return abbreviation.length > 5 &&
    /\s/.test(abbreviation.charAt(abbreviation.length - 5)) &&
    /^\d{4}$/.test(year)
    ? { base: abbreviation.slice(0, -5), year }
    : undefined;
}

/**
 * Read a law name cited short: a word or hyphen part ending in a lowercase letter plus G, O, OG,
 * V, or VO. A trailing comma, period, or parenthesized abbreviation ("AufenthaltsG (NAG)") is
 * dropped, and a state marker on either end and the year are read off. Undefined for a name with
 * nothing to spell out, one carrying a gazette or EU act number, and one past
 * {@link MAX_NAME_LENGTH}.
 */
export function readShortLawName(name: string): ShortLawName | undefined {
  const parsed = readLawName(name);
  return parsed && parsed.short !== parsed.full ? parsed : undefined;
}

/** Read state and year even on full titles, so spelling retries can check the same identity. */
export function readLawName(name: string): ShortLawName | undefined {
  if (name.length > MAX_NAME_LENGTH || ACT_NUMBER.test(name)) return;
  const bare = name
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.,]$/, '')
    .replace(/ \([^()]*\)$/, '');
  const words = bare.split(' ');
  const takeYear = () => (/^\d{4}$/.test(words.at(-1) ?? '') ? words.pop() : undefined);
  const stateAt = (index: number) =>
    STATE_BY_MARKER.get((words.at(index) ?? '').toLowerCase().replace(/\.$/, ''));

  // The year stands after a trailing marker ("JagdG Tir 2004") or before it.
  let year = takeYear();
  let state = stateAt(0);
  if (state !== undefined) words.shift();
  else {
    state = stateAt(-1);
    if (state !== undefined) words.pop();
  }
  year ??= takeYear();

  const short = words.join(' ');
  const full = short.replace(SHORTENED_PART, (ending) => ENDINGS[ending as keyof typeof ENDINGS]);
  if (!short) return;
  return {
    full,
    short,
    ...(state !== undefined && { state }),
    ...(year !== undefined && { year }),
  };
}

/** A name with its year, if it carries one. */
export function withYear(name: string, { year }: Pick<ShortLawName, 'year'>): string {
  return year === undefined ? name : `${name} ${year}`;
}

/** A text with one kind of space and of dash ("Immissionsschutzgesetz – Luft"). */
function tidy(text: string): string {
  return text.replace(/\s+/g, ' ').replace(/[–—]/g, '-').trim();
}

/**
 * A law's abbreviation or title as compared: in any case, with any spacing around a dash, "ss" for
 * "ß", and without a mark closing it. RIS files some with one ("Geo.", "AVG 1991,", Vorarlberg's
 * "BauG.") and citers add or omit it.
 */
export function comparableLawName(name: string): string {
  return compact(name).toLowerCase();
}

/**
 * A name as {@link comparableLawName} reads it, in its own case; `spacedDash` stands for a dash
 * with a space on both sides.
 */
function compact(name: string, spacedDash = '-'): string {
  return dropClosingMarks(tidy(name))
    .replaceAll(' - ', spacedDash)
    .replace(/ ?- ?/g, '-')
    .replaceAll('ß', 'ss');
}

/**
 * Compare two already normalized abbreviations. RIS also finds a filed hyphen under a space
 * in a federal cite ("BFA VG"). A filed space must still be a space, including before a year.
 */
export function matchesFederalAbbreviation(cited: string, filed: string): boolean {
  if (filed === cited) return true;
  if (filed.length !== cited.length || !filed.includes('-')) return false;
  for (let i = 0; i < filed.length; i++) {
    if (filed[i] !== cited[i] && !(filed[i] === '-' && cited[i] === ' ')) return false;
  }
  return true;
}

/** A name of a state's law without the state's own name. */
function withoutState(name: string, state: RisStateCode | undefined): string {
  const pattern = state === undefined ? undefined : STATE_IN_TITLE.get(state);
  return pattern === undefined ? name : name.replace(pattern.end, '').replace(pattern.start, '$1');
}

/** A title split at the last separator RIS puts before an appended abbreviation. */
const APPENDED = /^(.*\S)(?: - |, | \()([^()]+)\)?$/;
/** The kind of act a title names, before an optional year. */
const ACT_KIND = /(gesetz|verordnung|ordnung)(?: \d{4})?$/i;
/** One word, then an optional year: the shape of an abbreviation. */
const ONE_WORD = /^(\S+)(?: \d{4})?$/;
/** How an abbreviation of each kind of act ends. */
const KIND_LETTER = new Map([
  ['gesetz', /G$/],
  ['ordnung', /O$/],
  ['verordnung', /VO?$/],
]);

/**
 * True when `tail` abbreviates the title before it though the record files no such abbreviation
 * ("Kärntner Ortsbildpflegegesetz 1990 - K-OBG"): one word with the title's first letter and the
 * last one of its kind of act. A subject or a part after the dash is neither
 * ("Immissionsschutzgesetz – Luft", "… BH-Übertragungsverordnung - Kraftfahrdelikte") and stays.
 */
function abbreviatesTitle(title: string, tail: string): boolean {
  const word = ONE_WORD.exec(tail)?.[1];
  const kind = ACT_KIND.exec(title)?.[1]?.toLowerCase();
  if (word === undefined || kind === undefined) return false;
  return word.charAt(0) === title.charAt(0) && KIND_LETTER.get(kind)?.test(word) === true;
}

/** A title without the abbreviation RIS appends to it ("… - K-JG", "…, K-AOG", "… (WMG)"). */
function withoutAbbreviation(title: string, abbreviation: string | undefined): string {
  const [, head, tail] = APPENDED.exec(title) ?? [];
  if (head === undefined || tail === undefined) return title;
  const filed =
    abbreviation !== undefined && comparableLawName(tail) === comparableLawName(abbreviation);
  return filed || abbreviatesTitle(head, tail) ? head : title;
}

/** A name split from its year, as compared. */
function nameAndYear(name: string): { base: string; year?: string } {
  const { base, year } = splitTrailingYear(name) ?? { base: name };
  // Read apart, since older Styrian records put a period before the year too ("GBG. 1957").
  return { base: comparableLawName(base), ...(year !== undefined && { year }) };
}

/**
 * What a record says about a law name it was found under: it carries the name `whole`; it carries
 * it only as the front of a compound naming an `other-act` ("PassG-DV"); or neither, which leaves
 * it `open` whether the record is that law ("GVG-B 2005" for "GVG").
 */
export type LawNameStanding = 'open' | 'other-act' | 'whole';

/** The end of an act's name written out: "Passgesetz", "Durchführungsverordnung", "B-VG-Novelle". */
const ACT_WRITTEN_OUT = /(?:gesetz(?:buch)?|ordnung|novelle)$/i;
/**
 * The end of an act's abbreviation, a capital with or without a qualifier in capitals behind it:
 * "PassG", "UGB", "StO", "IG-L" — not "ElAbg".
 */
const ACT_ABBREVIATED = /(?:G|GB|O|V)(?:-\p{Lu}{1,3})?$/u;
/**
 * An abbreviated act behind another one's name: "DV", "KVO", "GO", "Werttarif-VO", "Nov.". One in
 * -G is left out, since it abbreviates a qualifier too ("EPVO-BSG", Binnenschifffahrtsgewerbe).
 */
const FURTHER_ACT_ABBREVIATED = /[\p{L}-][OV]$|^Nov\.?$/u;
/** The kind of act alone, which completes a name ("ORF-G") as often as it adds one ("ARG-VO"). */
const KIND_ALONE = /^(?:G|O|V|VO|Gesetz|Ordnung|Verordnung)$/;
/** What a dash joins to a name, behind the year the name may carry. */
const JOINED = /(?: \d{4})?([-–])([^\s–,;()„“”"]+)/y;

/** True when the name `front` and what a dash joins to it are two acts' names. */
function joinsFurtherAct(front: string, dash: string, joined: string): boolean {
  if (KIND_ALONE.test(joined)) return ACT_WRITTEN_OUT.test(front);
  if (!ACT_WRITTEN_OUT.test(front) && !ACT_ABBREVIATED.test(front)) return false;
  // Behind a spaced dash, RIS appends the abbreviation of the title before it ("… – InfoV").
  return ACT_WRITTEN_OUT.test(joined) || (dash === '-' && FURTHER_ACT_ABBREVIATED.test(joined));
}

/**
 * Read what a federal record says about the cited law name, year aside. A spaced dash joins the
 * parts of an abbreviation ("BFA-VG – DV") and separates those of a title ("Immissionsschutzgesetz
 * – Luft"), unless an act written out follows it ("Weingesetz – Kontrollverordnung"). The name as
 * the last part of a compound ("VVG" in "DLT-VVG") leaves the record open. Grounded in the 9,550
 * distinct federal titles and abbreviations in force on 2026-12-15.
 */
export function lawNameStanding(
  cited: string,
  { abbreviation = '', shortTitle = '' }: LawFields,
): LawNameStanding {
  const { base } = nameAndYear(cited);
  if (!base) return 'open';
  const spaced = base.includes(' ');
  if (spaced && matchesFederalAbbreviation(base, nameAndYear(abbreviation).base)) return 'whole';
  // A title's spaced dash is kept apart from a hyphen as "–".
  const fields = [compact(abbreviation), compact(shortTitle, '–')];
  let standing: LawNameStanding = 'open';
  let endsCompound = false;
  for (const field of fields) {
    const compared = field.toLowerCase().replaceAll('–', '-');
    // The same abbreviated prefix can identify a different act in either field, even when
    // only the title names that act ("IG-L – Abgasklassen-Kennzeichnungsverordnung").
    if (spaced && matchesFederalAbbreviation(base, compared.slice(0, base.length))) {
      const front = field.slice(0, base.length);
      JOINED.lastIndex = base.length;
      const [, dash = '', joined = ''] = JOINED.exec(field) ?? [];
      if (ACT_ABBREVIATED.test(front) && joinsFurtherAct(front, dash, joined))
        standing = 'other-act';
    }
    for (let at = compared.indexOf(base); at !== -1; at = compared.indexOf(base, at + 1)) {
      const end = at + base.length;
      if (/[\p{L}\p{N}]/u.test(field.charAt(at - 1) + field.charAt(end))) continue;
      const joinedInFront = field.charAt(at - 1) === '-';
      JOINED.lastIndex = end;
      const [, dash = '', joined = ''] = JOINED.exec(field) ?? [];
      const furtherAct = joinsFurtherAct(field.slice(at, end), dash, joined);
      if (dash === '-' || furtherAct) {
        if (furtherAct && !joinedInFront) standing = 'other-act';
      } else if (joinedInFront) endsCompound = true;
      else return 'whole';
    }
  }
  return endsCompound ? 'open' : standing;
}

/**
 * Whether a hit of the spelled-out search is the cited law, and how its year agrees; undefined
 * when it is another law or the record does not say.
 *
 * The law's short title must be the spelled-out name, whatever the state's own name in it and the
 * abbreviation appended to it — or its abbreviation the name as cited, since some states file a
 * law under that form ("NÖ NSchG 2000", the NÖ Naturschutzgesetz 2000). A cited year must be one
 * the title or the abbreviation carries. Only a law that carries none is judged by its original
 * gazette, which never postdates the cited year, and not for a year after `asOf`: the law then
 * in force under that name is an earlier one.
 *
 * @param state - The Bundesland searched; omit for federal law.
 * @param asOf - The in-force date searched, ISO `YYYY-MM-DD`.
 */
export function matchShortLawName(
  cited: ShortLawName,
  law: LawFields,
  asOf: string,
  state?: RisStateCode,
): ShortLawMatch | undefined {
  if (law.shortTitle === undefined) return;
  // Read alike on both sides: a cite can carry the state's name or the abbreviation too.
  const read = (name: string) =>
    nameAndYear(withoutState(withoutAbbreviation(tidy(name), law.abbreviation), state));
  const titled = read(law.shortTitle);
  const abbreviated = read(law.abbreviation ?? '');
  const name =
    titled.base === read(cited.full).base
      ? cited.full
      : state !== undefined && abbreviated.base === read(cited.short).base
        ? cited.short
        : undefined;
  if (name === undefined) return;

  const years = [titled.year, abbreviated.year].filter((year) => year !== undefined);
  const readAs = withYear(name, cited);
  if (cited.year === undefined) return { readAs, yearRank: years.length === 0 ? 0 : 1 };
  if (years.length > 0) return years.includes(cited.year) ? { readAs, yearRank: 0 } : undefined;
  const original = originalGazetteYear(law.originalGazetteNumber);
  return original !== undefined && original <= Number(cited.year) && cited.year <= asOf.slice(0, 4)
    ? { readAs: name, yearRank: 2 }
    : undefined;
}

/**
 * Lowercase German articles, prepositions, and clause openers that start a dependent phrase inside
 * a nominative title ("Gesetz zum Schutze des Hausrechtes", "Änderung des Finanzausgleichsgesetzes
 * 1985", "Durchführung des Grenzgängerabkommens"): once one appears, no later token is the title's
 * own head noun.
 */
const TITLE_CLAUSE_BREAK = new Set([
  'am',
  'an',
  'auf',
  'aus',
  'bei',
  'beim',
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
]);

/**
 * Genitive singular endings of German legal head nouns, matched against at most the last 24 chars
 * of one whitespace-free token so every token stays O(1). Ordered longest stem first.
 */
const GENITIVE_HEAD_ENDING =
  /(?:(gesetzbuch|vertrag|statut)(?:es|s)|(gesetz)es|(übereinkommen|uebereinkommen|abkommen)s|(recht)(?:es|s))(,?)$/i;
/** Neuter nominative adjectives ending in `-rechtes` ("artgerechtes", "aufrechtes"), never nouns. */
const ADJECTIVE_RECHT = /(?:ge|auf|senk|waag|wag|lot)rechtes$/i;
/**
 * Nominative act head nouns: when one appears before any genitive token, the title is already
 * nominative ("Gesetz zum Schutze des Hausrechtes", "Änderung des Finanzausgleichsgesetzes 1985")
 * and scanning stops.
 */
const NOMINATIVE_HEAD_NOUN =
  /(?:gesetzbuch|gesetz|verordnung|ordnung|vertrag|statut|übereinkommen|uebereinkommen|abkommen|kundmachung|änderung|abänderung|durchführung|aufhebung|novelle|satzung|konvention|charta|beschluss|erlass|entschließung|vereinbarung|richtlinie),?$/i;

/**
 * A provision reference inside a parenthetical ("Art62 StrukturanpassungsG", "Art. 15a B-VG",
 * "Art. II ...", "Paragraph 5 ...", "Anlage 1 ...", "Anlage A ...", "Abs. 1a ...", "Z 5b ...",
 * "Nr. 5 ...", "Abschn. 2 ...", "Abschnitt III ...", "Buchst. a ...", "TP 1 ...", "sublit. aa ...",
 * "lit. a ..."): an omnibus-act or provision citation, never a law abbreviation. Roman numerals
 * and letters after `Art`/`Anl`/`Abschn` require a dot or space so real abbreviations such as
 * `ArtV`, `AnlV`, `ZPO`, `NrG`, `AbsG`, `TPG`, and `ÖStP 2025` stay intact, and a preceding
 * hyphen never opens a provision keyword.
 */
const PAREN_PROVISION = new RegExp(
  String.raw`(?<![\p{L}\d-])(?:(?:[Aa][Rr][Tt](?:[Ii][Kk][Ee][Ll])?)(?:\.?\s*(?:\d|[Ee][Ii][Nn][Ss](?![\p{L}\d]))|(?:\.\s*|\s+)${ROMAN_ARTIKEL_NUMBER})|[Pp][Aa][Rr][Aa][Gg][Rr][Aa](?:[Pp][Hh]|[Ff])(?:[Ee][Nn]|[Ee]?[Ss])?\s+(?:\d|[Ee][Ii][Nn][Ss](?![\p{L}\d]))|(?:[Aa][Nn][Ll][Aa][Gg][Ee]\s+|[Aa][Nn][Ll]\.?\s*)\d|(?:[Aa][Nn][Ll][Aa][Gg][Ee]\s+|[Aa][Nn][Ll](?:\.\s*|\s+))(?:${CANONICAL_ROMAN}(?![\p{L}\d])|[A-Z](?![\p{L}\d]))|[Aa][Bb][Ss][Cc][Hh][Nn](?:[Ii][Tt][Tt][Ee]?)?(?:\.\s*|\s+)(?:\d{1,3}[a-z]{0,2}|${CANONICAL_ROMAN}|[A-Za-z])(?![\p{L}\d])|(?:[Aa][Bb][Ss](?:[Aa][Tt][Zz](?:[Ee][Ss])?|(?:[äÄ]|[Aa][Ee])[Tt][Zz][Ee][Nn]?)?\.?|[Zz](?:[Ii](?:[Ff]{1,2}(?:[Ee][Rr][Nn]?)?)?)?\.?|[Nn][Rr]\.?|[Nn][Uu][Mm][Mm][Ee][Rr][Nn]?|TP\.?|[Tt][Aa][Rr][Ii][Ff][Pp][Oo][Ss][Tt](?:[Ee][Nn])?)\s*\d{1,3}[a-z]{0,2}(?![\p{L}\d])|(?:(?:[Ss][Uu][Bb]-?)?[Ll][Ii][Tt](?:[Ee][Rr][Aa])?|[Bb][Uu][Cc][Hh][Ss][Tt](?:[Aa][Bb][Ee][Nn]?)?)(?:\.\s*|\s+)[a-z]{1,2}(?![\p{L}\d]))`,
  'u',
);

const PROTOCOL_QUALIFIER = /\([^()]*protokoll[^()]*\)/i;
/** Suffixes after `<abbr>-` that name a distinct ordinance or amendment, never a qualifier like `-B`. */
const FURTHER_ACT_SUFFIX = /^(?:v|vo|dv|nov\.?)(?:-|$)/i;

/** Strip a trailing appended abbreviation when it matches the law's filed abbreviation (with or without its year). */
function withoutFiledAbbreviation(title: string, abbreviation: string): string {
  const [, head, tail] = APPENDED.exec(title) ?? [];
  if (head === undefined || tail === undefined) return title;
  const normalizedTail = comparableLawName(tail);
  const normalizedAbbr = comparableLawName(abbreviation);
  return normalizedTail === normalizedAbbr ||
    normalizedTail === splitTrailingYear(normalizedAbbr)?.base
    ? head
    : title;
}

/** Normalize a law's title or abbreviation for paired comparison, stripping an appended filed abbreviation and state markers. */
function readLawIdentity(
  raw: string,
  state: RisStateCode | undefined,
  filedAbbreviation?: string,
): { base: string; year?: string } {
  let text = tidy(raw);
  if (filedAbbreviation !== undefined) {
    text = withoutFiledAbbreviation(text, filedAbbreviation);
  }
  text = withoutState(text, state);
  const { base, year } = splitTrailingYear(text) ?? { base: text };
  const stripped = withoutState(base, state);
  return {
    base: comparableLawName(stripped || base),
    ...(year !== undefined && { year }),
  };
}

/** True when a short title carries `year` as its trailing year or as a standalone year word when it has no trailing year. */
function shortTitleCarriesYear(
  shortTitle: string | undefined,
  filedShortYear: string | undefined,
  year: string,
): boolean {
  if (filedShortYear !== undefined) return filedShortYear === year;
  return shortTitle !== undefined && tidy(shortTitle).split(/\s+/).includes(year);
}

/** Two names that must identify the same law, including any year and state qualifier. */
export interface LawPair {
  readonly abbreviation: string;
  readonly title: string;
}

/**
 * Read only the final parenthesis. A protocol qualifier can be part of the title itself.
 * A title usually has a legal head noun. Where it doesn't ("Fleischuntersuchungsgebühren"),
 * require a noun heading and a distinctive mixed-case or hyphenated abbreviation ("WrFlUGV").
 * Provision-bearing parentheticals ("Art62 StrukturanpassungsG", "Anlage 1 ...") are excluded.
 */
export function readLawPair(name: string): LawPair | undefined {
  if (!name.endsWith(')')) return;
  const open = name.lastIndexOf('(');
  if (open <= 0) return;
  const abbreviation = name.slice(open + 1, -1).trim();
  if (
    !/^(?:\d+\.\s*)?\p{L}[\p{L}\d.\s–—-]*$/u.test(abbreviation) ||
    /^(?:eu|eg|ewg|egks|euratom)$/i.test(abbreviation) ||
    PAREN_PROVISION.test(abbreviation) ||
    !(/^[\p{Ll}\d.-]+$/u.test(abbreviation) || /\p{Lu}[\p{Ll}\d.-]*\p{Lu}/u.test(abbreviation))
  )
    return;
  const title = name.slice(0, open).trim();
  if (!/^(?:\d+\.\s*)?\p{L}/u.test(title) || ACT_NUMBER.test(title)) return;
  let depth = 0;
  for (const ch of title) {
    if (ch === '(') depth++;
    if (ch === ')' && --depth < 0) return;
  }
  if (depth !== 0) return;
  const words = title.split(/\s+/);
  const first = words[0] ?? '';
  if (
    !words.some((word) => NOMINATIVE_HEAD_NOUN.test(word)) &&
    !(
      /^\p{Lu}/u.test(first) &&
      !TITLE_CLAUSE_BREAK.has(first.toLowerCase()) &&
      /(?:\p{Ll}\p{Lu}|-|[A-Z] \d{4}$)/u.test(abbreviation)
    )
  )
    return;
  return { title, abbreviation };
}

/**
 * Compare whole names. RIS can append the filed abbreviation to the Kurztitel in state law,
 * invert or omit state markers under a known Bundesland, file the year on only one of
 * `Kurztitel` or `Abkuerzung`, and put the Stammfassung and a translation label beside the title
 * on § 0. Neither a substring of a protocol's title nor a reference in its publication history
 * identifies the convention.
 */
export function matchesLawPair(
  pair: LawPair,
  law: LawFields & { readonly title?: string },
  state?: RisStateCode,
): boolean {
  if (!law.abbreviation) return false;
  const citedTitle = readLawIdentity(pair.title, state, law.abbreviation);
  const citedAbbr = readLawIdentity(pair.abbreviation, state);
  const filedAbbr = readLawIdentity(law.abbreviation, state);
  const filedShort = readLawIdentity(law.shortTitle ?? '', state, law.abbreviation);
  if (!citedTitle.base || !citedAbbr.base || !filedAbbr.base) return false;
  if (
    citedTitle.year !== undefined &&
    citedAbbr.year !== undefined &&
    citedTitle.year !== citedAbbr.year
  )
    return false;
  if (citedAbbr.base !== filedAbbr.base) return false;
  const abbrYearOk =
    citedAbbr.year === undefined ||
    citedAbbr.year === filedAbbr.year ||
    (filedAbbr.year === undefined &&
      shortTitleCarriesYear(law.shortTitle, filedShort.year, citedAbbr.year));
  if (!abbrYearOk) return false;
  if (filedShort.base !== '' && citedTitle.base === filedShort.base) {
    const titleYearOk =
      citedTitle.year === undefined ||
      citedTitle.year === filedShort.year ||
      (filedShort.year === undefined && filedAbbr.year === citedTitle.year);
    if (titleYearOk) return true;
  }
  if (!law.title) return false;
  const rawTitle = law.title
    .split(/^[ \t]*StF\.?[ \t]*:/im, 1)[0]
    ?.trim()
    .replace(/^\(Übersetzung\)/i, '');
  if (!rawTitle) return false;
  const full = comparableLawName(rawTitle);
  const citedRaw = comparableLawName(pair.title);
  const rawAbbr = comparableLawName(law.abbreviation);
  const rawShort = comparableLawName(law.shortTitle ?? '');
  const fullNoState =
    state !== undefined ? comparableLawName(withoutState(tidy(rawTitle), state)) : full;
  const citedNoState =
    state !== undefined ? comparableLawName(withoutState(tidy(pair.title), state)) : citedRaw;
  return (
    full === citedRaw ||
    (state !== undefined && fullNoState === citedNoState) ||
    full === `${citedRaw} (${rawAbbr})` ||
    (rawShort !== '' && full === `${citedRaw} (${rawShort}-${rawAbbr})`)
  );
}

/**
 * True when a hit's filed abbreviation (and years) do not contradict a cited pair's abbreviation.
 * Used to guard shortened-title and umlaut retries after a paired § 0 miss and as the
 * abbreviation check on non-exact literal provision fallback.
 */
export function pairAbbreviationCompatible(
  pair: LawPair,
  law: LawFields,
  state?: RisStateCode,
): boolean {
  const abbrStanding = lawNameStanding(pair.abbreviation, law);
  if (abbrStanding === 'other-act') return false;
  const citedTitle = readLawIdentity(pair.title, state, law.abbreviation);
  const citedAbbr = readLawIdentity(pair.abbreviation, state);
  if (!citedAbbr.base) return false;
  if (
    citedTitle.year !== undefined &&
    citedAbbr.year !== undefined &&
    citedTitle.year !== citedAbbr.year
  )
    return false;
  const filedShort = law.shortTitle
    ? readLawIdentity(law.shortTitle, state, law.abbreviation)
    : undefined;
  const citedYear = citedAbbr.year ?? citedTitle.year;
  if (citedYear !== undefined && filedShort?.year !== undefined && filedShort.year !== citedYear)
    return false;
  if (law.abbreviation) {
    const filedAbbr = readLawIdentity(law.abbreviation, state);
    if (!filedAbbr.base) return false;
    if (citedYear !== undefined && filedAbbr.year !== undefined && filedAbbr.year !== citedYear)
      return false;
    if (
      citedAbbr.year !== undefined &&
      filedAbbr.year === undefined &&
      !shortTitleCarriesYear(law.shortTitle, filedShort?.year, citedAbbr.year)
    )
      return false;
    const exact =
      citedAbbr.base === filedAbbr.base ||
      (state === undefined && matchesFederalAbbreviation(citedAbbr.base, filedAbbr.base));
    const qualified =
      filedAbbr.base.startsWith(`${citedAbbr.base}-`) &&
      !FURTHER_ACT_SUFFIX.test(filedAbbr.base.slice(citedAbbr.base.length + 1));
    return exact || qualified;
  }
  return (
    abbrStanding === 'whole' ||
    (law.shortTitle !== undefined &&
      abbreviatesTitle(tidy(law.shortTitle), tidy(pair.abbreviation)))
  );
}

/**
 * True when a non-exact literal provision hit agrees with both sides of a cited pair (such as
 * "Staatsgrundgesetz (StGG)" against "Staatsgrundgesetz über die allgemeinen Rechte der
 * Staatsbürger" / "StGG", or "Grundversorgungsgesetz (GVG)" against "GVG-B 2005"), rejecting
 * conflicting abbreviations or titles, year mismatches, and unmatched protocol qualifiers.
 */
export function pairCompatible(
  pair: LawPair,
  law: LawFields & { readonly title?: string },
  state?: RisStateCode,
): boolean {
  if (matchesLawPair(pair, law, state)) return true;
  const titleStanding = lawNameStanding(pair.title, law);
  if (titleStanding === 'other-act') return false;
  if (!pairAbbreviationCompatible(pair, law, state)) return false;
  if (!law.shortTitle) return false;
  if (PROTOCOL_QUALIFIER.test(law.shortTitle) && !PROTOCOL_QUALIFIER.test(pair.title)) return false;
  const citedTitle = readLawIdentity(pair.title, state, law.abbreviation);
  const filedShort = readLawIdentity(law.shortTitle, state, law.abbreviation);
  if (!citedTitle.base || !filedShort.base) return false;
  if (citedTitle.year !== undefined) {
    const filedAbbrYear =
      law.abbreviation !== undefined ? readLawIdentity(law.abbreviation, state).year : undefined;
    const yearMatches =
      citedTitle.year === filedShort.year ||
      (filedShort.year === undefined && filedAbbrYear === citedTitle.year) ||
      shortTitleCarriesYear(law.shortTitle, filedShort.year, citedTitle.year);
    if (!yearMatches) return false;
  }
  return (
    filedShort.base === citedTitle.base ||
    filedShort.base.startsWith(`${citedTitle.base} `) ||
    filedShort.base.startsWith(`${citedTitle.base}-`) ||
    titleStanding === 'whole'
  );
}

const SPACE_CHAR = /\s/;
const GENITIVE_TAIL_WINDOW = 24;

function isSpace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || SPACE_CHAR.test(ch);
}

/**
 * Normalize a genitive legal head noun in a cited law title to its nominative form before
 * searching RIS ("Bundes-Verfassungsgesetzes" → "Bundes-Verfassungsgesetz", "Strafgesetzbuchs" →
 * "Strafgesetzbuch", "Statuts der Landeshauptstadt Graz" → "Statut der Landeshauptstadt Graz",
 * "Immissionsschutzgesetzes – Luft" → "Immissionsschutzgesetz – Luft"). Only the title's own head
 * noun (before any internal article, preposition, or nominative head noun) is de-inflected, so
 * nominative titles whose tail carries an internal genitive ("Gesetz zum Schutze des Hausrechtes",
 * "Änderung des Finanzausgleichsgesetzes 1985", "Durchführung des Grenzgängerabkommens") stay
 * intact. Runs in a single linear pass with O(1) suffix checks per token.
 */
export function normalizeGenitiveLawTitle(title: string): string {
  let i = 0;
  while (i < title.length) {
    while (i < title.length && isSpace(title.charAt(i))) i++;
    if (i >= title.length) break;
    const start = i;
    while (i < title.length && !isSpace(title.charAt(i))) i++;
    const token = title.slice(start, i);
    if (TITLE_CLAUSE_BREAK.has(token.toLowerCase())) return title;
    const tailOffset = Math.max(0, token.length - GENITIVE_TAIL_WINDOW);
    const tail = tailOffset === 0 ? token : token.slice(tailOffset);
    const match = GENITIVE_HEAD_ENDING.exec(tail);
    if (match !== null) {
      const stem = match[1] ?? match[2] ?? match[3] ?? match[4];
      const comma = match[5] ?? '';
      const absIndex = tailOffset + match.index;
      const isRecht = match[4] !== undefined;
      const tailBare = comma === '' ? tail : tail.slice(0, -1);
      if (
        stem !== undefined &&
        (!isRecht || ((absIndex > 0 || token.charAt(0) === 'R') && !ADJECTIVE_RECHT.test(tailBare)))
      ) {
        const normalized = `${token.slice(0, absIndex)}${stem}${comma}`;
        return `${title.slice(0, start)}${normalized}${title.slice(i)}`;
      }
    }
    if (NOMINATIVE_HEAD_NOUN.test(tail)) return title;
  }
  return title;
}
