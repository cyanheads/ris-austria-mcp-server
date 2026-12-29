---
name: ris-austria-guide
description: Austrian legal research with the ris_* tools — from a citation to the legally binding gazette text, from a statute section to court headnotes and full decisions, a law's version history over a date window, and a government bill to its explanatory notes and enacted gazette. Use when working with Austrian statutes, BGBl./LGBl. citations, Geschäftszahlen, RIS-Justiz RS numbers, or Austrian ECLIs.
license: Apache-2.0
metadata:
  author: cyanheads
  version: "1.9"
---

## Scope

RIS holds Austrian law only, in German, with no API key: consolidated federal, state, and municipal law, the federal and state gazettes, court and tribunal decisions, the federal lawmaking pipeline, and sectoral announcements. EU acts are not consolidated here. `ris_lookup_citation` answers a DSGVO or Charter cite with `found: false` and a EUR-Lex link, but the Austrian decisions that apply those acts are here, reached through the case-law `norm` filter.

Three record classes answer different questions, so pick the one that fits before you search:

| You need | Read | Binding? |
|:--|:--|:--|
| What the law says on a date | consolidated law (`BrKons` federal, `LrKons` state) | No, informational |
| The text as promulgated, to quote or cite | the gazette entry (`BgblAuth` 2004+, `LgblAuth`) | Yes, `authentic` with a signed PDF |
| How courts read a provision | case law: Rechtssatz headnotes and decision texts | Decisions |

A federal gazette entry from before 2004 (`BgblPdf`) is `historical_record`. RIS has no signed PDF for it, so cite its gazette number.

## Identifiers

| Identifier | Looks like | Comes from | Use it with |
|:--|:--|:--|:--|
| `law_id` (Gesetzesnummer) | `10001597` (DSG) | any consolidated-law record | `ris_search_legislation` `law_id`, for every section or every version of one law |
| `original_gazette`, `latest_change_gazette` on a consolidated record | `BGBl. I Nr. 165/1999`, `BGBl. I 1999 Nr. 165`, `RGBl. 1916 Nr. 427`, `Bundesgesetzblatt Teil eins, Nr. 165 aus 1999` | the same record; `promulgation` joins them (`… zuletzt geändert durch …`) and `latest_change_relation` says what the change did | `ris_lookup_citation`, one cite per call: the original act, then the act that produced this version (number-first, year-first `BGBl I 2018/24`, year-before-`Nr.`, `BGBI.`, and spelled-out/screen-reader `<n> aus <yyyy>` / `Teil` / `römisch` forms with a real number/year pair all resolve; bare titles like `Bundesgesetzblattgesetz` stay norm searches). A BGBl., RGBl., StGBl., or state-marked cite (`LGBlNÖ Nr. 72/2016`) resolves as written, a plain `LGBl.` cite needs `state` set to the record's Bundesland, and other organs (dRGBl., GZ, ABl., `GVBlTirVbg.`) do not resolve. The whole `promulgation` string also works: it resolves the first cite and names the rest |
| Niederösterreich Gliederungszahl | `0001/1-62` | `systematic_number` on an `LgblNO` historical gazette record | `ris_search_gazette` with `scope: niederoesterreich`, `state_era: legacy`, and `systematic_number`. Use the four-digit family (`0001`) to find related entries, or add `in_force_as_of` to select a date. |
| Geschäftszahl | `1Ob78/26s`, `Ro 2026/03/0016` | `case_numbers` on case-law records | `ris_search_case_law` `case_number` (same court), or `ris_lookup_citation` |
| RIS-Justiz RS number | `RS0022961` | OGH headnote citations in decisions and commentary | `ris_lookup_citation` resolves it to that headnote (`RIS-Justiz RS0022961 [T3]` too; the bracketed T number is a Beisatz inside the same Rechtssatz and is not searched). `rechtssatz_numbers` on a justiz headnote carries it. A full-text search lists the decisions citing it (see Gates) |
| VwGH Rechtssatz ordinal / dated cite | `Ra 2023/21/0160 RS 3`, `2006/08/0319 E 19. Dezember 2007 RS 2`, `Ra 2021/03/0328 E VS 27. Juni 2022 RS 3`, `Ra 2023/21/0101 B 09.02.2026` | VwGH headnote and decision cites | `ris_lookup_citation` resolves `E\|B [VS] <date>` (calendar-checked offline; filtered by `decision_date` and `E`/`B` kind before ranking or ordinal selection) and/or `RS <n>` via `rechtssatz_ordinal` on a vwgh headnote record |
| Rechtssatz ECLI | `ECLI:AT:OGH0002:1959:RS0022961` | `ecli` on a Justiz Rechtssatz | `ris_lookup_citation` resolves it |
| Gazette `document_url` / `eli` | `https://…/eli/bgbl/I/2012/51/20120605` | BgblAuth and LgblAuth gazette records | pass it to `ris_get_document` as `document_url`, over https or http; it reads as the entry's `document_number` + `application`. `ris_lookup_citation` resolves it to the entry too, and a path that spells a gazette cite (this shape, or `…/eli/bgbl/1974/60` with no part as before 1997) followed by nothing but date, language, or format segments resolves as that cite; a provision's path cut before its document number (`…/eli/bgbl/i/1999/165/A2P4`) does not |
| Consolidated `eli` / `document_url` | `https://www.ris.bka.gv.at/eli/bgbl/1974/60/P75/NOR12029618` | BrKons and LrKons records | `ris_lookup_citation` resolves it to that provision, in force or not (`in_force_as_of` and `state` do not apply); `ris_get_document` reads it as `document_url` |
| Any other record's `document_url` | a `Dokument.wxe` web view | every application without an ELI | `ris_get_document` reads it as `document_url`; nothing is fetched from the link |

## Gates

- **Try the spelling on the act.** `ss` can stand for `ß`, but `Aerztegesetz` can miss `Ärztegesetz`. For a phrase in `query`, put double quotes around the words. On a miss, check a suggested spelling against the original before trying it. `ue` is part of the word in `Steuer`.
- **Write an article in `norm` in any spelling.** `DSGVO Art6`, `Art. 6 DSGVO`, and `Artikel 6 MRK` are each searched under `Art6`, `Art 6`, and `Artikel 6`, joined by ODER, because RIS indexes all three and they never match one another; the notice names the expression sent. Token order and periods do not matter, and a value mixing spellings is also searched as written. Combine terms with `UND`/`ODER`/`NICHT`: `AND` and `OR` are literal words in this filter, and in `query` they are operators only on English translations (`language: english`, where `UND` is not). A value with `(`, `)`, or `"` is sent as written, and so is a joined `Artikel6`. Write a § as `ABGB §1295`. One string works across courts even where a court stores something longer: VwGH files `32016R0679 DSGVO Art6`, and `DSGVO Art6` returns the same set. An article- or section-level filter also matches its sub-provisions (`Abs1 litf`) and the OGH index suffixes (`ABGB §1295 IIc`), so start at § / Art level and narrow from the results.
- **Pass `state` for state law.** Without it, `ris_lookup_citation` searches federal law only: `§ 1 TROG 2022` misses, and the same cite with `state: tirol` resolves to `LrKons`. On `ris_search_legislation`, set the Bundesland as `scope`. A state gazette organ that names its Bundesland (`LGBlNÖ Nr. 72/2016`) needs no hint, and a `state` naming another Bundesland is reported as not applied. A state marker in a law name (`Krnt JagdG 2000`) likewise selects that state's law over `state`, and a name the courts shorten to -G, -O, -OG, -V, or -VO (`PrivatstiftungsG §17`) is searched spelled out once nothing else matched. On federal lookups without `state`, `GFK`, `FlKonv`, and `Genfer Flüchtlingskonvention` map directly to *Konvention über die Rechtsstellung der Flüchtlinge*. A federal law RIS files under a longer name comes back with a note naming it (`GVG §5` → `GVG-B 2005`), so check that it is the law you mean.
- **Norm citations and Roman Artikel normalize automatically.** `ris_lookup_citation` drops outer parentheses, leading sentence words (`gemäß DSG § 6`), lowercase definite articles before the law (`§ 879 des ABGB`), `Abschnitt`/`Abschn.` sub-provisions and optional trailing `)` on `Abs`/`Z`/`Nr`/`TP`/`lit`/`Buchst.`/`Abschnitt`, and version clauses (`idF` / `i.d.F.` / `in der [Stamm]Fassung` with a version-not-applied note; bare `idgF` / `in der geltenden Fassung` with no note unless followed by a gazette; a trailing promulgation gazette on `§ 28 Abs. 1 VwGVG, BGBl. I Nr. 33/2013` offered in miss guidance), normalizes genitive legal head-noun titles (`Bundes-Verfassungsgesetzes`, `Strafgesetzbuchs`), resolves `GGG Art. 5, § 1` as a nested §, and falls back from `Art. X § Y` to `Art X` only when no hit of that law carries `§` (`Art. 6 § 1 EMRK` resolves; `Art. 5 § 99 GGG` does not). Canonical uppercase Roman Artikel (`Art. XLII EGZPO`, `Art. XIIIa EGZPO`, `Art. V § 1 GGG`) convert to Arabic in both `ris_lookup_citation` and `ris_search_legislation` when `section_type` is `Artikel` (explicit or inferred from `Art.`/`Artikel` prefixes), since RIS indexes Artikel under Arabic numbers (`Anlage`, `Paragraph`, `Alle`, and lowercase Roman stay unconverted).
- **Quote binding text from the gazette, not from consolidated law.** Consolidated documents come back `consolidated_informational`. Before you call a wording "the law", follow the version's `promulgation` to the amending act (workflow 1).
- **Read `beachte` alongside the dates.** ABGB § 11 has no recorded end date, yet the RIS note says it has no effect. A tax provision can also specify which assessment years it covers. On court records the same field can cite commentary or related decisions.
- **Skip versions that never took effect.** If a version's `in_force_until` is earlier than its `in_force_from`, a later amendment replaced it before it entered force. Example: the DSG rows from BGBl. I Nr. 120/2017, dated 2018-05-25 → 2018-05-24, were superseded by BGBl. I Nr. 24/2018.
- **RIS's change date is not a legal amendment.** `ris_track_changes` lists every record RIS re-touched. Non-deleted rows carry `imported` (`Technisch.ImportTimestamp`, the timestamp the History window filters on) even where RIS omits `changed` (gazette, promulgation, sectoral, and PDF applications). One or two days in `BrKons` can return over a hundred rows, mostly versions of laws that left force years ago. For "what changed in the law", use the `entered_force_from/to` window on `ris_search_legislation`. Use the change feed for mirrors and sync.
- **On a Rechtssatz, `decision_date` is the date of the newest decision linked to it,** not the date the rule was first stated. `case_numbers[0]` and the date inside `document_number` (`JJR_19590311_…`) give the origin; with `include_decisions: true`, `decisions[]` dates each decision it covers.
- **Keep the decision date when citing a case.** `OGH vom 22.1.2022, 6 Ob 56/21k` and `6 Ob 56/21k (22.1.2022)` identify a decision. On a headnote, check the date attached to that case number in `decisions[]`. If `resolution_note` says the date could not be checked, verify it in the decision text.
- **Allow for indexing delays on `vwgh`.** A recent decision with `evaluation_pending: true` can be missing from both `norm` and `index` results. Search `norm: '"Auswertung in Arbeit"'` with a full-text `query` and the same date bounds. The pending count covers the court in that window, so it cannot tell you how many pending decisions address your provision.
- **Resolve an RS number with `ris_lookup_citation`; list the decisions citing it by full text.** `ris_lookup_citation` on `RS0022961` returns that Rechtssatz, whatever `court` you pass. `ris_search_case_law` with `court: justiz` and `query: "RS0022961"` returns that Rechtssatz plus the decision texts that cite it. The Rechtssatz ECLI resolves through `ris_lookup_citation` too.
- **A Geschäftszahl resolves only to a document carrying it** (letter case, the spaces in `4 Ob 28/01y`, a trailing `ua`, and a missing register word such as `Ra` do not matter; a space on both sides of a dash inside the number does), else `found: false`. A sheet number after it (`Ra 2026/03/0027-5`, `W221 1436056-1/5E`) is left off when no decision carries the whole; the note says so, and since several decisions can share one case number, compare `decision_date` with your source. A text filter RIS ignores (`!!!`) fails as `invalid_query`; `§`, `%`, and `&` are searched. `ris_list_reference` takes `value` for one entry (`topic: applications, value: BrKons`).
- **A VwGH Rechtssatz's ECLI number is not its RS ordinal.** RS 3 of Ra 2023/21/0160 carries ECLI …L02, so cite and match by `rechtssatz_ordinal`.
- **Read PDF-only documents through `ris_get_document`, not by fetching the PDF.** Council minutes, party-transparency decisions, district and municipal promulgations, court rules, and draft covering letters come back as extracted text with `text_source: pdf`. The `--- Page N of M ---` lines are the tool's markers, not document text, and extraction can scramble tables and footnotes. Check any figure, date, or quotation you rely on against the PDF the notice names, and for an `authentic` application cite that signed PDF, not the extraction.

## Workflows

### 1. Citation → current text → binding text

1. `ris_lookup_citation` on the cite, adding `state` for state law. The record carries `law_id`, `promulgation`, `original_gazette`, and `latest_change_gazette`.
2. `ris_get_document` returns the current consolidated text.
3. Pass `latest_change_gazette` (with `state` for a plain `LGBl.` cite) to `ris_lookup_citation`. A 2004+ federal act comes back `authentic` with `authentic_pdf_url`, and `ris_get_document` on its `document_number` + `BgblAuth` returns its text as `authentic`. The amending act may be an omnibus law: BGBl. I Nr. 51/2012 amends many laws, so find the article that touches yours.

### 2. Statute section → headnotes → decisions

1. Cover each relevant court in turn, one call per court. Data-protection questions run through `dsk`, `bvwg`, `vwgh`, and `vfgh`. For OGH civil and criminal law, use `justiz` with `court_name: OGH`.
2. Filter `norm` as described under Gates, with `decision_type: headnote` when you want the abstracted rules first.
3. Set `include_decisions: true` on a justiz, vfgh, or verg headnote to see the linked decisions, their dates and any Beisatz (what a `[T1]` refers to). A long-standing justiz headnote can list over 200, so narrow first. Pass a `case_numbers` entry as `case_number` with `decision_type: full_text`. Several texts can share that number. Check `decision_date` and read the matching documents with `ris_get_document`.

### 3. What changed in a law over a window

1. Get `law_id` from any record of the law.
2. `ris_search_legislation` with `law_id` and `entered_force_from/to` returns one row per section version that entered force in the window (dozens of rows for the DSG in 2018). Page through the results. A force window cannot be combined with `include_all_versions`. Drop the rows that never took effect (see Gates).
3. Each row's `latest_change_gazette` names the act that produced that version. Look up that act for its binding text and its title.
4. For the full history of one section, use `law_id` with `section_from`/`section_to` and `include_all_versions: true`. Every version comes back with its in-force window.
5. To reverse-lookup consolidated provisions whose original or latest-change gazette matches a BGBl./LGBl. number, filter `ris_search_legislation` with `gazette_number` (bare `<number>/<YYYY>`, e.g. `98/2025`, or NÖ systematic number) and optional `gazette_organ` (within `in_force_as_of`, today by default, or `include_all_versions: true`).

### 4. Government bill → explanatory notes → enacted gazette

1. `ris_search_drafts` with `stage: government_bills`, or `review_drafts` with `in_review_on` for drafts still under consultation.
2. Read the Erläuterungen through its `materials[].url` (the server instructions cover this). The *Allgemeiner Teil* gives the purpose and the constitutional basis. The *Besonderer Teil* explains each amendment item (`Zu Z 1 …`). Erläuterungen too long to return whole come back as an outline of their own headings, one entry per `Zu Z …` note, so pass that note's name in `sections` to read just it. `Textgegenüberstellung` is the old/new redline.
3. To find the enacted version, call `ris_search_gazette` with `title` set to the name of the law being amended and `published_from` set to the bill's `decided` date. The bill amending the Bildungsinvestitionsgesetz (adopted 2025-12-10) came back as BGBl. I Nr. 3/2026, `authentic`. An amending act gets no consolidated entry of its own. Its changes appear in the amended law's consolidated versions.
4. On the gazette entry, check `parliamentary_materials` to trace the act back to Parliament. For BGBl. I Nr. 98/2025, look for bill 310 in period XXVIII. A motion starts with `Initiativantrag` instead. Older gazettes may give a citation for each chamber, and states may link directly to the motion and committee report.
