/**
 * @fileoverview The nine Bundesländer and their RIS request spellings. RIS uses three
 * different shapes depending on the application: `Bundesland.SucheIn<Land>` boolean flags
 * (LrKons/LgblAuth; Lgbl has only seven — no Niederösterreich, no Wien), a flat ASCII enum
 * ("Kaernten" — Gr, GrA, Vbl, Lvwg, Uvs, and Spg's RSG `Land`), and a flat umlauted enum
 * ("Kärnten" — Bvb only). Grounded in the request XSDs and live probes (2026-07-05):
 * sending the wrong spelling fails schema validation. Also the two-letter code RIS writes in
 * ELIs, and the fold that maps a caller's spelling of a state (German, capitalized, umlauted,
 * English) onto the tool-parameter code.
 * @module services/ris/reference/states
 */

/** One Bundesland with every RIS request spelling. */
export interface RisState {
  /** State code used by tool `scope`/`state` parameters (lowercase). */
  readonly code: string;
  /**
   * Two-letter code RIS writes in state ELIs (`/eli/lgbl/{eliCode}/…`, uppercase on current
   * records and lowercase on some 2014–2015 ones) and in LgblAuth document numbers
   * (`LGBLA_{eliCode}_…`). Verified against each LgblAuth record's `Bundesland` (2026-11-09).
   */
  readonly eliCode: string;
  /** Boolean flag element under `Bundesland.` for LrKons / LgblAuth / Lgbl. */
  readonly flagParam: string;
  /** Flat enum value for Gr, GrA, Vbl, Lvwg, Uvs, and Spg `Land` (ASCII, no umlauts). */
  readonly flatAscii: string;
  /** Flat enum value for Bvb (umlauted). */
  readonly flatUmlaut: string;
  /** Whether the historical non-authentic Lgbl gazette carries this state. */
  readonly inLgbl: boolean;
  /** German proper name. */
  readonly name: string;
}

/** All nine Bundesländer. */
export const RIS_STATES = [
  {
    code: 'burgenland',
    name: 'Burgenland',
    eliCode: 'BU',
    flagParam: 'SucheInBurgenland',
    flatAscii: 'Burgenland',
    flatUmlaut: 'Burgenland',
    inLgbl: true,
  },
  {
    code: 'kaernten',
    name: 'Kärnten',
    eliCode: 'KA',
    flagParam: 'SucheInKaernten',
    flatAscii: 'Kaernten',
    flatUmlaut: 'Kärnten',
    inLgbl: true,
  },
  {
    code: 'niederoesterreich',
    name: 'Niederösterreich',
    eliCode: 'NI',
    flagParam: 'SucheInNiederoesterreich',
    flatAscii: 'Niederoesterreich',
    flatUmlaut: 'Niederösterreich',
    inLgbl: false,
  },
  {
    code: 'oberoesterreich',
    name: 'Oberösterreich',
    eliCode: 'OB',
    flagParam: 'SucheInOberoesterreich',
    flatAscii: 'Oberoesterreich',
    flatUmlaut: 'Oberösterreich',
    inLgbl: true,
  },
  {
    code: 'salzburg',
    name: 'Salzburg',
    eliCode: 'SA',
    flagParam: 'SucheInSalzburg',
    flatAscii: 'Salzburg',
    flatUmlaut: 'Salzburg',
    inLgbl: true,
  },
  {
    code: 'steiermark',
    name: 'Steiermark',
    eliCode: 'ST',
    flagParam: 'SucheInSteiermark',
    flatAscii: 'Steiermark',
    flatUmlaut: 'Steiermark',
    inLgbl: true,
  },
  {
    code: 'tirol',
    name: 'Tirol',
    eliCode: 'TI',
    flagParam: 'SucheInTirol',
    flatAscii: 'Tirol',
    flatUmlaut: 'Tirol',
    inLgbl: true,
  },
  {
    code: 'vorarlberg',
    name: 'Vorarlberg',
    eliCode: 'VO',
    flagParam: 'SucheInVorarlberg',
    flatAscii: 'Vorarlberg',
    flatUmlaut: 'Vorarlberg',
    inLgbl: true,
  },
  {
    code: 'wien',
    name: 'Wien',
    eliCode: 'WI',
    flagParam: 'SucheInWien',
    flatAscii: 'Wien',
    flatUmlaut: 'Wien',
    inLgbl: false,
  },
] as const satisfies readonly RisState[];

/** A state code — the value every state-valued tool parameter takes. */
type RisStateCode = (typeof RIS_STATES)[number]['code'];

/**
 * The standard English names that differ from the German one, keyed in folded form. Each names
 * exactly one state; Burgenland, Salzburg, and Vorarlberg read the same in both languages.
 */
const ENGLISH_STATE_NAMES = new Map<string, RisStateCode>([
  ['vienna', 'wien'],
  ['tyrol', 'tirol'],
  ['carinthia', 'kaernten'],
  ['styria', 'steiermark'],
  ['lower austria', 'niederoesterreich'],
  ['upper austria', 'oberoesterreich'],
]);

/**
 * Upper bound on a trimmed state-name candidate before NFC normalization: the longest valid
 * German or English name in decomposed form is 17 UTF-16 code units (`Niederösterreich` in NFD),
 * leaving room for padded internal spaces without normalizing arbitrary caller strings.
 */
const MAX_STATE_NAME_LENGTH = 64;

/** Two or more consecutive combining marks never appear in any Austrian state name. */
const COMBINING_MARK_RUN = /\p{M}{2}/u;

/**
 * Fold a caller's spelling of a state onto the code a state-valued parameter takes: the German
 * name ("Niederösterreich", composed or decomposed), any capitalization, surrounding or doubled
 * whitespace, the ASCII transliteration, and the English names above. After trimming, values
 * that are empty, longer than {@link MAX_STATE_NAME_LENGTH} UTF-16 code units, or carry
 * consecutive combining marks return unchanged before normalization. Otherwise the trimmed
 * value is NFC-normalized, whitespace-collapsed, and lowercased, ä/ö/ü become ae/oe/ue, and the
 * result is returned when `accepted` holds it — so the same fold reaches `federal`, `district`,
 * and `municipal` on fields that offer them. Every other value, and every non-string, comes
 * back exactly as sent, so the enum rejects it with the same error as before the fold.
 */
export function foldStateName(value: unknown, accepted: ReadonlySet<string>): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_STATE_NAME_LENGTH ||
    COMBINING_MARK_RUN.test(trimmed)
  ) {
    return value;
  }
  const folded = trimmed
    .normalize('NFC')
    .replace(/\s+/gu, ' ')
    .toLowerCase()
    .replaceAll('ä', 'ae')
    .replaceAll('ö', 'oe')
    .replaceAll('ü', 'ue');
  if (accepted.has(folded)) return folded;
  const code = ENGLISH_STATE_NAMES.get(folded);
  return code !== undefined && accepted.has(code) ? code : value;
}
