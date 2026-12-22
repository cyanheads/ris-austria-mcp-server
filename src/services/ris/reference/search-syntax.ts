/**
 * @fileoverview RIS search-expression grammar: boolean operators, wildcard rules per field
 * type, phrase quoting, and which parameters belong to which expression type. From the OGD
 * Handbook V2.6 and the request XSD expression types (FulltextSearchExpression,
 * PhraseSearchExpression, ExactMatchSearchExpression, TermSearchExpression).
 * @module services/ris/reference/search-syntax
 */

/** One syntax rule. */
export interface SearchSyntaxRule {
  /** Where it applies. */
  readonly appliesTo: string;
  /** What it does. */
  readonly description: string;
  /** The syntax element. */
  readonly element: string;
  /** Example, when helpful. */
  readonly example: string | null;
}

/** The RIS search grammar. */
export const RIS_SEARCH_SYNTAX = [
  {
    element: 'German spelling',
    appliesTo: 'title, query, norm',
    description:
      'RIS ignores letter case and treats ss and ß alike. Write ä, ö and ü as written in the source. The spellings ae, oe and ue can miss an umlaut.',
    example: 'Ärztegesetz 1998',
  },
  {
    element: 'UND / AND',
    appliesTo: 'Full-text fields (query / Suchworte)',
    description:
      'Both terms must match. UND in every German collection, AND only in the English translations (ris_search_legislation language: english); neither spelling is an operator in the other.',
    example: 'Datenschutz UND Auskunft',
  },
  {
    element: 'ODER / OR',
    appliesTo: 'Full-text fields (query / Suchworte)',
    description:
      'Either term matches. ODER in every German collection, OR only in the English translations (ris_search_legislation language: english); neither spelling is an operator in the other.',
    example: 'Datenschutz ODER Datensicherheit',
  },
  {
    element: 'NICHT / NOT',
    appliesTo: 'Full-text fields (query / Suchworte)',
    description:
      'Excludes documents matching the term. NICHT in every German collection, NOT only in the English translations (ris_search_legislation language: english); neither spelling is an operator in the other.',
    example: 'Datenschutz NICHT Video',
  },
  {
    element: '( )',
    appliesTo: 'Full-text fields (query / Suchworte)',
    description: 'Groups boolean sub-expressions.',
    example: '(Datenschutz ODER DSGVO) UND Beschwerde',
  },
  {
    element: '"..."',
    appliesTo: 'Full-text fields (query / Suchworte)',
    description:
      'Quotes an exact phrase. Full-text query converts paired „…“, “…”, „…”, »…«, «…» and ‚…‘ to straight double quotes with a notice. Title searches, including query on BgblAlt, are unchanged.',
    example: '"personenbezogene Daten"',
  },
  {
    element: '* (full-text)',
    appliesTo: 'Full-text fields (query / Suchworte)',
    description:
      'Wildcard — trailing-only in full-text fields ("Datenschutz*" works, "*schutz" does not). At least two literal characters must adjoin the star.',
    example: 'Datenschutz*',
  },
  {
    element: '* (phrase fields)',
    appliesTo:
      'Phrase fields: title (Titel), number fields (Bgblnummer, Lgblnummer, Avnnummer), issuer (EinbringendeStelle), gazette_organ (Kundmachungsorgan), municipality on consolidated municipal law (Gr) only',
    description:
      'Wildcard allowed leading or trailing; at least two literal characters must adjoin the star. For consolidated-law gazette filtering, gazette_number (KundmachungsorganNummer) validates standard "<number>/<YYYY>" or Niederösterreich systematic ("6075-1", "8240/2-0") shapes without wildcards.',
    example: 'DSG* or *gesetz',
  },
  {
    element: 'exact-match fields',
    appliesTo:
      'law_id (Gesetzesnummer), Kundmachungsnummer, Avsv issuer (Urheber), Erlaesse ministry (Bundesministerium), Mrp issuer (Einbringer), session_number (Sitzungsnummer), legislature (Gesetzgebungsperiode), district_authority (Bezirksverwaltungsbehoerde), municipality on municipal gazettes (GrA)',
    description:
      'No wildcards, no partial matching — the value must match the stored string completely, including any "(ABBR)"-style suffix.',
    example: 'Urheber: "Österreichische Gesundheitskasse (ÖGK)"',
  },
  {
    element: 'Gliederungszahl',
    appliesTo: 'systematic_number (legacy Niederösterreich gazette, LgblNO)',
    description:
      'Matches a full classification or its four-digit family. Preserve leading zeros. Partial compound codes do not prefix-match, and wildcards are rejected.',
    example: '0001/1-62, 6075-1, or the family 0001',
  },
  {
    element: 'full-text-typed identifiers',
    appliesTo: 'case_number (Geschaeftszahl / GZ), norm (Norm)',
    description:
      'Typed as full-text expressions upstream — an exact Geschäftszahl returns that decision, and norm citations match the format returned in norms_cited ("DSG §1", "DSGVO Art32"). In norm, RIS reads a period as nothing and "Abs. 1" as "Abs1", but indexes an article three ways that never match one another — Art6, Art. 6, Artikel 6 — so a norm naming an article in any of them is searched as an ODER of all three (plus the value as written when its articles mix spellings), and the notice names the expression. Combine norm terms with UND/ODER/NICHT; AND and OR match as words there.',
    example: 'Norm: "Art. 6 DSGVO" → (Art6 DSGVO) ODER (Art 6 DSGVO) ODER (Artikel 6 DSGVO)',
  },
] as const satisfies readonly SearchSyntaxRule[];
