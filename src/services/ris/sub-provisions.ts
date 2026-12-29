/**
 * @fileoverview The parts of a provision a German-language cite names after the §/Artikel number
 * — Absatz, Ziffer, litera, and the ordinal and noun forms ("zweiter Satz", "5. Fall", "UAbs. 1").
 * RIS files a provision whole, so a lookup reads these only to tell them from the law's name. The
 * sources here compose into larger patterns, case-sensitive unless one says otherwise.
 * @module services/ris/sub-provisions
 */

/** Case-insensitive character-class source for one German keyword ("Satz" → "[Ss][Aa][Tt][Zz]"). */
function ci(word: string): string {
  return [...word]
    .map((ch) =>
      ch.toLowerCase() === ch.toUpperCase() ? ch : `[${ch.toUpperCase()}${ch.toLowerCase()}]`,
    )
    .join('');
}

/** A letter as a cite writes one, for character classes. */
const LETTER = 'A-Za-zÄÖÜäöüß';

/** The Artikel keyword, matched case-insensitively letter by letter so the rest keeps its case. */
export const ARTIKEL = String.raw`[Aa][Rr][Tt](?:[Ii][Kk][Ee][Ll])?\.?`;

/**
 * Canonical uppercase Roman numeral (1–3999), strictly bounded to 15 characters max
 * (`MMMDCCCLXXXVIII`) so matching stays linear on any input.
 */
export const CANONICAL_ROMAN =
  '(?=[IVXLCDM])M{0,3}(?:CM|CD|D?C{0,3})(?:XC|XL|L?X{0,3})(?:IX|IV|V?I{0,3})';

/**
 * Canonical uppercase Roman Artikel number (1–3999) with an optional single lowercase letter
 * suffix ("XLII", "XIIIa"), ending before any letter or digit. Uppercase-only avoids lowercase
 * German abbreviations ("Art. d. B-VG", "Art. v. …", "Art. i.V.m.", "Art. iv") and rejects
 * non-canonical runs ("IIII", "VX", "IM").
 */
export const ROMAN_ARTIKEL_NUMBER = `${CANONICAL_ROMAN}[a-z]?(?![${LETTER}0-9])`;

const ROMAN_DIGIT_VALUE = new Map<string, number>([
  ['I', 1],
  ['V', 5],
  ['X', 10],
  ['L', 50],
  ['C', 100],
  ['D', 500],
  ['M', 1000],
]);
const CANONICAL_ROMAN_WITH_SUFFIX = new RegExp(`^(${CANONICAL_ROMAN})([a-z])?$`);

/**
 * Convert a canonical uppercase Roman numeral (1–3999) with an optional single lowercase letter
 * suffix ("XLII" → "42", "XIIIa" → "13a") to Arabic. Returns `undefined` for lowercase,
 * non-canonical, or non-Roman strings.
 */
export function romanToArabic(value: string): string | undefined {
  const match = CANONICAL_ROMAN_WITH_SUFFIX.exec(value);
  if (match?.[1] === undefined) return undefined;
  const roman = match[1];
  let total = 0;
  for (let i = 0; i < roman.length; i++) {
    const current = ROMAN_DIGIT_VALUE.get(roman.charAt(i)) ?? 0;
    const next = ROMAN_DIGIT_VALUE.get(roman.charAt(i + 1)) ?? 0;
    total += current < next ? -current : current;
  }
  return `${total}${match[2] ?? ''}`;
}

/** A parenthesized Absatz ("(1)", "(1a)", "(1aa)"), as legal writing and EU cites write it. */
export const PAREN_ABSATZ = String.raw`\(\d+[a-zA-Z]{0,2}\)`;

/** A word joining two provisions or sub-provisions ("und", "bis", "iVm"). */
export const WORD_JOINER = String.raw`\b(?:${ci('bis')}|${ci('und')}|[Uu]\.?|${ci('sowie')}|${ci('oder')}|${ci('bzw')}\.?|[Ii]\.?\s*[Vv]\.?\s*[Mm]\.?|${ci('in')}\s+${ci('Verbindung')}\s+${ci('mit')})(?![${LETTER}.])`;

/**
 * German ordinal words preceding a sub-provision noun: erster–zwölfter (including siebter and
 * siebenter, ASCII fuenfter / zwoelfter), letzter, vorletzter, feminine -e (erste Alternative,
 * zweite Variante), and inflected -en (fünften Fall). Excludes neuter -es so law titles like
 * "Erstes Rückstellungsgesetz" or "Zweites COVID-19-Gesetz" never match.
 */
export const ORDINAL_WORD = `(?:${[
  'erst',
  'zweit',
  'dritt',
  'viert',
  'fünft',
  'fuenft',
  'sechst',
  'siebt',
  'siebent',
  'acht',
  'neunt',
  'zehnt',
  'elft',
  'zwölft',
  'zwoelft',
  'letzt',
  'vorletzt',
]
  .map(ci)
  .join('|')})[Ee][RrNn]?`;

/** Full German sub-provision nouns (longest prefix first: Satzteil before Satz). */
const LONG_NOUN = [
  'Satzteil',
  'Satz',
  'Halbsatz',
  'Teilsatz',
  'Fall',
  'Teilstrich',
  'Spiegelstrich',
  'Gedankenstrich',
  'Unterabsatz',
  'Alternative',
  'Variante',
]
  .map(ci)
  .join('|');
/** Short sub-provision noun abbreviations; HS and TS stay uppercase so random text never matches. */
const SHORT_NOUN = `(?:HS|TS|${ci('UAbs')})`;

/** The nouns an ordinal precedes: those above and Absatz, which takes its number after it. */
const ORDINAL_NOUN = `${LONG_NOUN}|${ci('Absatz')}|${SHORT_NOUN}`;

/**
 * A keyword its number follows, in the spellings decisions write: Absatz (Abs, Absätze), Ziffer
 * (Z, Zi, Zif, Ziff, Ziffern), Nummer (Nr), and Tarifpost (TP). TP stays uppercase.
 */
const NUMBER_KEYWORD = `(?:${ci('Abs')}(?:${ci('atz')}(?:${ci('es')})?|(?:[äÄ]|${ci('ae')})${ci('tze')}[Nn]?)?|[Zz](?:[Ii](?:[Ff]{1,2}(?:${ci('er')}[Nn]?)?)?)?|[Nn][Rr]|${ci('Nummer')}[Nn]?|TP|${ci('Tarifpost')}(?:${ci('en')})?)`;
/** A keyword its letter follows: litera (lit), sublitera (sublit), and Buchstabe (Buchst). */
const LETTER_KEYWORD = `(?:(?:${ci('sub')}-?)?${ci('lit')}(?:${ci('era')})?|${ci('Buchst')}(?:${ci('abe')}[Nn]?)?)`;

/** A keyword and its number: "Abs 1a", "Absatz 2", "Z 5b", "Ziff. 1", optionally followed by ")". */
const NUMBERED = String.raw`${NUMBER_KEYWORD}\.?\s*\d+[a-zA-Z]{0,2}\)?`;
/**
 * A keyword and its letter ("lit a", "litera aa", "Buchst. e", "lit. a)"). It requires a dot,
 * a space, or the lowercase compact form ("lita"), so titles like "LitG", "LitG 2020", and
 * "Literaturgesetz 2020" are never clipped.
 */
const LETTERED = String.raw`(?:${LETTER_KEYWORD}(?:\.\s*|\s+)[a-zA-Z]{1,2}|(?:sub)?lit[a-z]{1,2})\)?`;
/**
 * An Abschnitt sub-provision ("Abschnitt A", "Abschn. A", "Abschn A", compact uppercase
 * "AbschnA", numbered "Abschnitt 2", Roman "Abschnitt II"), optionally followed by ")". Compact
 * form requires uppercase or digits (never lowercase `Abschn[a-z]`) so words like
 * "Abschnittsbevollmächtigter" and titles carrying "Abschnitt" stay untouched.
 */
const ABSCHNITT_VALUE = String.raw`(?:\d+[a-zA-Z]{0,2}|[IVXLCDM]{2,10}|[A-Za-z])`;
const ABSCHNITT_COMPACT_VALUE = String.raw`(?:\d+[a-zA-Z]{0,2}|[IVXLCDM]{2,10}|[A-Z])`;
const ABSCHNITT = String.raw`(?:(?:${ci('Abschnitt')}${ci('e')}?|${ci('Abschn')})(?:\.\s*|\s+)${ABSCHNITT_VALUE}|${ci('Abschn')}${ABSCHNITT_COMPACT_VALUE})(?![${LETTER}0-9])\)?`;

/**
 * Where a sub-provision noun ends: before no letter, and before a hyphen only when another
 * sub-provision follows it ("1. Fall-3. Fall"). So law titles like "Satzung",
 * "Fallschirmverordnung", "Alternativfinanzierungsgesetz", "HS-QSG", and "TSG" never match.
 */
const NOUN_END = String.raw`(?![${LETTER}]|-(?!\s*(?:(?:\d+\.\s*|${ORDINAL_WORD}\s+)(?:${ORDINAL_NOUN})(?![${LETTER}])|(?:${LONG_NOUN}|${SHORT_NOUN}\.?)\s*\d|${NUMBERED}|${LETTERED}(?![${LETTER}])|${ABSCHNITT})))`;

/**
 * A sub-provision noun, long or in its optionally dotted short form. Absatz is none: before its
 * number it is a keyword, and after an ordinal it is in {@link ORDINAL_SUB_PROVISION_NOUN}.
 */
export const SUB_PROVISION_NOUN = String.raw`(?:${LONG_NOUN}|${SHORT_NOUN}\.?)${NOUN_END}`;
/** A sub-provision noun after an ordinal: "letzter Absatz", "2. Satz", "1. HS.". */
export const ORDINAL_SUB_PROVISION_NOUN = String.raw`(?:${ORDINAL_NOUN}\.?)${NOUN_END}`;

/** Non-digit-led sub-provision tokens — safe directly after a number without digit overlap. */
const LETTER_LED_SUB_PROVISION_TOKEN = String.raw`(?:${NUMBERED}|${LETTERED}|${ABSCHNITT}|${ORDINAL_WORD}\s+${ORDINAL_SUB_PROVISION_NOUN}|(?:${LONG_NOUN}|${SHORT_NOUN}\.?)\s*\d+)`;
/**
 * A non-parenthesized sub-provision token (Absatz, Ziffer, litera, Abschnitt, ordinal + noun, or
 * noun + cardinal) — never a law abbreviation: a keyword requires its number or letter, so "ZPO",
 * "ZVG", and "Z-Gesetz" are never caught. Every branch is prefix-disjoint.
 */
export const WORD_SUB_PROVISION_TOKEN = String.raw`(?:${LETTER_LED_SUB_PROVISION_TOKEN}|\d+\.\s*${ORDINAL_SUB_PROVISION_NOUN})`;
/** Any single sub-provision token, parenthesized Absätze included. */
export const SUB_PROVISION_TOKEN = `(?:${WORD_SUB_PROVISION_TOKEN}|${PAREN_ABSATZ})`;
/** A sub-provision token opening with a letter or "(" — safe directly after a number. */
export const ATTACHED_SUB_PROVISION_TOKEN = `(?:${LETTER_LED_SUB_PROVISION_TOKEN}|${PAREN_ABSATZ})`;

/** One ordinal, in digits ("2.") or words ("zweiter"). */
const ORDINAL = String.raw`(?:\d+\.|${ORDINAL_WORD}(?![${LETTER}]))`;
/** What joins two ordinals sharing one noun: "1., 2. und 5. Fall", "2.-5. Fall". */
export const ORDINAL_JOIN = String.raw`(?:\s*[,–&-]\s*|\s+${WORD_JOINER}\s+)`;

/**
 * One item of a cite, for reading it left to right: a §/Artikel number, a sub-provision (`named`),
 * or a run of ordinals with the noun that makes it one (`noun`). Reading in order is what tells
 * the "1." of "Abs1. UAbs. 1" from an ordinal: "Abs1" has already taken the number. A run with no
 * noun still matches whole, so its ordinals are read once.
 */
const CITED_ITEM = new RegExp(
  String.raw`(?:(?<!§)§+\s*\d+(?:[a-zA-Z](?![${LETTER}0-9]))?|(?<![${LETTER}])${ARTIKEL}\s*(?:\d+(?:[a-zA-Z](?![${LETTER}0-9]))?|${ROMAN_ARTIKEL_NUMBER}))|(?:(?<![${LETTER}])|(?<=\d[a-zA-Z]))(?<named>${NUMBER_KEYWORD}\.?\s*\d+(?:[a-zA-Z]{1,2}(?![${LETTER}0-9]))?\)?|${LETTERED}(?![${LETTER}])|${ABSCHNITT}|(?:${LONG_NOUN}|${SHORT_NOUN}\.?)\s*\d+)|(?<![${LETTER}0-9])${ORDINAL}(?:${ORDINAL_JOIN}${ORDINAL})*(?<noun>\s*(?:${ORDINAL_NOUN})${NOUN_END})?`,
  'g',
);

/** Where a sub-provision stands in a cite: `end` is exclusive and leaves out a closing dot. */
interface SubProvisionSpan {
  readonly end: number;
  readonly start: number;
}

/**
 * The sub-provisions of a cite in order, each list of ordinals sharing a noun as one ("2. und 5.
 * Fall"). One pass over the text.
 */
export function subProvisionSpans(cite: string): SubProvisionSpan[] {
  const spans: SubProvisionSpan[] = [];
  for (const item of cite.matchAll(CITED_ITEM)) {
    if ((item.groups?.named ?? item.groups?.noun) === undefined) continue;
    spans.push({ start: item.index, end: item.index + item[0].length });
  }
  return spans;
}

/** "eins", which RIS's spelled-out text writes for the number 1. */
const EINS = `${ci('eins')}(?![${LETTER}0-9])`;
const EINS_WORD = new RegExp(EINS);
/** The word for § before its number ("Paragraph 61"); the plural stands for §§. */
const PARAGRAPH_WORD = new RegExp(
  String.raw`(?<![${LETTER}])paragra(?:ph|f)(?:(?<plural>en)|e?s)?\s+(?=\d|${EINS})`,
  'gi',
);
/**
 * A §/Artikel keyword before its number (Arabic, "eins", or uppercase Roman after Artikel),
 * matched case-sensitively so only the keywords ignore case while Roman numerals stay uppercase.
 */
export const SPELLED_PROVISION = String.raw`(?<![${LETTER}])(?:${ci('paragra')}(?:${ci('ph')}|[Ff])(?:${ci('en')}|[Ee]?[Ss])?\s+(?:\d|${EINS})|${ARTIKEL}\s*(?:\d|${EINS}|${ROMAN_ARTIKEL_NUMBER}))`;

/** A letter written with its number ("1a", "14aa"). */
const COMPACT_LETTERS = `[a-zA-Z]{1,2}(?![${LETTER}0-9])`;
/**
 * A space and the letter it sets off from a number ("Absatz 2 a", "Paragraph 28 a"). Never "f"
 * ("and following") or "u" (und), nor the letter opening "z 2" or "i. V. m.".
 */
const SPACED_LETTER = String.raw`\s(?![Zz]\.?\s*\d|[Ii]\.?\s*[Vv]|[FfUu])[a-zA-Z](?=\s*,|\s|\)|$)`;

/**
 * One part of a provision as RIS's spelled-out text or a caller writes it: a keyword and its
 * number (`numbered`), letter (`lettered`), or Abschnitt (`abschnitt`), an ordinal or cardinal
 * noun (`ordered`, `counted`), a parenthesized Absatz, a §/Artikel number, or "ff" (`following`).
 * That text writes "sublit. aa" as "Sub-Litera, a, a", "1. Satz" as "eins, Satz" (`split`), and
 * "ff" as "f, f". A noun with its own number after it ("2, UAbs. 1") takes none from before the
 * comma, and a number that opens a law's name ("1. COVID-19-JuBG") is no part.
 */
const PART_AT = new RegExp(
  String.raw`\s*(?:(?<numbered>${NUMBER_KEYWORD})\.?\s*(?:\d+|${EINS})(?:${COMPACT_LETTERS}|${SPACED_LETTER})?\)?|(?<lettered>${LETTER_KEYWORD})(?:\.\s*|,\s*|\s+)(?<letter>[a-zA-Z]{1,2})(?<twice>,\s*\k<letter>)?\)?(?![${LETTER}])|(?<compact>(?:sub)?lit)[a-z]{1,2}\)?(?![${LETTER}])|(?<abschnitt>${ci('Abschnitt')}${ci('e')}?|${ci('Abschn')})(?:(?:\.\s*|,\s*|\s+)(?:\d+(?:${COMPACT_LETTERS}|${SPACED_LETTER})?|${EINS}|[IVXLCDM]{2,10}|[A-Za-z])|(?:\d+(?:${COMPACT_LETTERS})?|[IVXLCDM]{2,10}|[A-Z]))(?![${LETTER}0-9])\)?|${ORDINAL}(?:${ORDINAL_JOIN}${ORDINAL})*\s*(?<ordered>${ORDINAL_NOUN})\.?${NOUN_END}|(?<counted>${LONG_NOUN}|${SHORT_NOUN})\.?\s*(?:\d+|${EINS})|(?:\d+|${EINS}),\s*(?<split>${ORDINAL_NOUN})\.?${NOUN_END}(?!\.?\s*(?:\d|${EINS}))|${PAREN_ABSATZ}|(?<romanMarker>${ARTIKEL}\s*)${ROMAN_ARTIKEL_NUMBER}|(?<marker>(?:§+|${ARTIKEL})\s*)?(?:\d+(?!\d|\.\s?[${LETTER}])|${EINS})(?:(?!ff)${COMPACT_LETTERS}|${SPACED_LETTER})?|(?<following>f,\s*f|ff?)\.?(?=\s|,|$))`,
  'y',
);
/**
 * Bare canonical uppercase Roman numeral continuing an Artikel list ("Art. I, II EGVG",
 * "Art. XIII, XIIIa EGZPO"), never matching a hyphenated law name ("I-Law").
 */
const LIST_ROMAN_AT = new RegExp(
  String.raw`\s*${ROMAN_ARTIKEL_NUMBER}(?=\s|[,–&(]|-(?=${ROMAN_ARTIKEL_NUMBER}|\d)|$|${ATTACHED_SUB_PROVISION_TOKEN})`,
  'y',
);
/**
 * The next letter of a list ("Litera a und b"), or the first of a range ("lit. a, c-e"). A hyphen
 * before anything but a letter or a number is part of a law's name ("e-GovG").
 */
const LIST_LETTER_AT = new RegExp(
  String.raw`\s*[a-z]{1,2}\)?(?=\s|[,–&]|-\s*(?:[a-z]{1,2}\)?(?![${LETTER}])|(?:§+\s*|${ARTIKEL}\s*)?\d)|$)`,
  'y',
);
const COMMAS_AT = /\s*,[\s,]*/y;
/** What joins two parts; the spelled-out text can leave a comma after it. */
const JOINER_AT = new RegExp(String.raw`\s*(?:[–&-]|${WORD_JOINER})\s*(?:,\s*)?`, 'y');

/** The provision a cite opens with, else its first §, else its first Artikel. */
const FIRST_PROVISION = [
  String.raw`^(?:§+\s*(?:\d|${EINS})|${ARTIKEL}\s*(?:\d|${EINS}|${ROMAN_ARTIKEL_NUMBER}))`,
  String.raw`(?<!§)§+\s*(?:\d|${EINS})`,
  String.raw`(?<![${LETTER}])${ARTIKEL}\s*(?:\d|${EINS}|${ROMAN_ARTIKEL_NUMBER})`,
].map((source) => new RegExp(source));
/** An Artikel number with more than space or a comma between it and the end of the text. */
const ARTIKEL_APART = new RegExp(
  String.raw`(?<![${LETTER}])${ARTIKEL}\s*(?:\d+(?!\d|[a-zA-Z]?\s*(?:,\s*)?$)|${ROMAN_ARTIKEL_NUMBER}(?!\s*(?:,\s*)?$))`,
);

interface Part {
  /** What its keyword or noun names, one spelling per kind; absent for a number or a letter. */
  readonly kind?: string;
  readonly length: number;
  /** Set on a number with its own § or Artikel, whose parts are named afresh. */
  readonly marked?: boolean;
  /** Set on a canonical uppercase Roman Artikel marker ("Art. I"), enabling bare Roman list items. */
  readonly roman?: boolean;
  /** The part in its short form's spelling, with any space before it. */
  readonly text: string;
}

const FOLLOWING = 'ff';
/** The kind a keyword's spellings share, by how they start; a noun is a kind of its own. */
const KEYWORD_KINDS = ['abschn', 'abs', 'z', 'n', 'sub', 'lit', 'buchst'] as const;

function kindOf(keyword: string): string {
  const word = keyword.toLowerCase();
  return KEYWORD_KINDS.find((start) => word.startsWith(start)) ?? word;
}

function stickyMatch(pattern: RegExp, s: string, at: number): RegExpExecArray | null {
  pattern.lastIndex = at;
  return pattern.exec(s);
}

/** The part at `at`, or `undefined` where anything else starts — the law's name, usually. */
function partAt(
  s: string,
  at: number,
  afterKeyword: boolean,
  afterRomanArtikel: boolean,
): Part | undefined {
  const match = stickyMatch(PART_AT, s, at);
  if (match === null) {
    const roman = afterRomanArtikel ? stickyMatch(LIST_ROMAN_AT, s, at)?.[0] : undefined;
    if (roman !== undefined) return { length: roman.length, text: roman };
    const letter = afterKeyword ? stickyMatch(LIST_LETTER_AT, s, at)?.[0] : undefined;
    return letter === undefined ? undefined : { length: letter.length, text: letter };
  }
  const [written] = match;
  const {
    abschnitt,
    compact,
    counted,
    following,
    letter,
    lettered,
    marker,
    numbered,
    ordered,
    romanMarker,
    split,
    twice,
  } = match.groups ?? {};
  const { length } = written;
  if (following !== undefined) {
    return { kind: FOLLOWING, length, text: written.replace(/f,\s*f/, 'ff') };
  }
  const keyword = numbered ?? lettered ?? compact ?? abschnitt ?? ordered ?? counted ?? split;
  const kind = keyword === undefined ? {} : { kind: kindOf(keyword) };
  if (lettered !== undefined && written.includes(',')) {
    const letters = twice === undefined ? letter : `${letter}${letter}`;
    const close = written.endsWith(')') ? ')' : '';
    return { ...kind, length, text: ` ${lettered} ${letters}${close}` };
  }
  let text = written.replace(EINS_WORD, '1');
  if (abschnitt !== undefined && text.includes(',')) text = text.replace(/,\s*/, ' ');
  if (numbered !== undefined) text = text.replace(/\s(?=[a-z]\)?$)/, '');
  if (split !== undefined) text = text.replace(/,\s*/, '. ');
  return {
    ...kind,
    length,
    marked: marker !== undefined || romanMarker !== undefined,
    ...(romanMarker !== undefined && { roman: true }),
    text,
  };
}

/**
 * A cite with the spelled-out provisions of its first norm written short. RIS repeats every cite
 * in its decision pages for screen readers as "Paragraph 61, Absatz 2, FPG" or "Artikel 130,
 * Absatz eins, Ziffer 2 a, B-VG", which read here as "§ 61 Absatz 2 FPG" and "Artikel 130 Absatz 1
 * Ziffer 2a B-VG". "Paragraph" reads as § wherever a number follows it, which it does in no federal
 * title ("… nach Paragrafen des Strafgesetzes 1945 …"). Everything else stays as written, the law's
 * name and what follows it included.
 *
 * The comma that sets a part off from the next is dropped before a part of another kind, a word
 * joiner, and — in a cite opening with its provision — the law. One before a number, a letter, a
 * §/Artikel, or a part of a kind already named joins a list ("Absatz 1, Absatz 2"; "lit. a, c-e";
 * "Z 4, Abs 3" after an Abs) and stays. A cite that opens with its law keeps the comma before whatever is no part ("DSG §1,
 * VStG" cites two laws), and every comma when its first § belongs to a later cite than its Artikel
 * ("B-VG Art7 Abs1, StGB §2, Abs1").
 */
export function readSpelledOut(cite: string): string {
  const s = cite.replace(PARAGRAPH_WORD, (_word, plural?: string) =>
    plural === undefined ? '§ ' : '§§ ',
  );
  let start: number | undefined;
  for (const pattern of FIRST_PROVISION) start ??= pattern.exec(s)?.index;
  if (start === undefined || ARTIKEL_APART.test(s.slice(0, start))) return s;
  let at = start;
  let read = s.slice(0, at);
  const kinds: string[] = [];
  let inRomanArtikel = false;
  let part = partAt(s, at, false, false);
  while (part !== undefined) {
    const opens = read === '';
    read += part.text;
    at += part.length;
    if (part.marked) {
      kinds.length = 0;
      inRomanArtikel = part.roman === true;
    }
    if (part.kind !== undefined) {
      const named = kinds.indexOf(part.kind);
      if (named >= 0) kinds.length = named;
      kinds.push(part.kind);
    }
    const afterKeyword = kinds.length > 0;
    const comma = stickyMatch(COMMAS_AT, s, at)?.[0] ?? '';
    const joiner = stickyMatch(JOINER_AT, s, at + comma.length)?.[0];
    if (joiner !== undefined) {
      read += `${comma === '' ? '' : ' '}${joiner.replace(/,\s*$/, '')}`;
      at += comma.length + joiner.length;
      part = partAt(s, at, afterKeyword, inRomanArtikel);
      continue;
    }
    part = partAt(s, at + comma.length, afterKeyword, inRomanArtikel);
    if (comma === '') {
      // A keyword written on to the number before it ("§ 44Abs. 1", "Abs1Z2"), or "§ 8ff".
      const attached = part?.kind !== undefined && !/^\s/.test(part.text);
      if (start === 0 && attached && (opens || part?.kind !== FOLLOWING)) read += ' ';
      continue;
    }
    if (part === undefined && start > 0) continue;
    const listed =
      part !== undefined &&
      part.kind !== FOLLOWING &&
      (part.kind === undefined || kinds.includes(part.kind));
    read += listed ? comma.replace(/,[\s,]*,/, ',') : ' ';
    at += comma.length;
    if (part !== undefined) part = { ...part, text: part.text.trimStart() };
  }
  return read + s.slice(at);
}
