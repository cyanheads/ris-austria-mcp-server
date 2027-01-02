<div align="center">
  <h1>@cyanheads/ris-austria-mcp-server</h1>
  <p><b>Search Austrian consolidated federal & state law, court decisions, and the authentic Bundesgesetzblatt from the official RIS via MCP. Keyless. STDIO or Streamable HTTP.</b>
  <div>9 Tools • 1 Resource</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-0.6.17-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/ris-austria-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.6.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/@cyanheads/ris-austria-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/ris-austria-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.1.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.5.0-blueviolet.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/ris-austria-mcp-server/releases/latest/download/ris-austria-mcp-server.mcpb) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in GitHub Copilot](https://img.shields.io/badge/Install_in-GitHub_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22ris-austria-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40cyanheads%2Fris-austria-mcp-server%22%5D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

</div>

<div align="center">

**Public Hosted Server:** [https://ris-austria.caseyjhand.com/mcp](https://ris-austria.caseyjhand.com/mcp)

</div>

---

## Overview

Austrian law from [RIS](https://www.ris.bka.gv.at/), the government's official legal information system: federal, state, and municipal law, court decisions, official gazettes back to 1848, draft legislation, and ministerial decrees. Every document is labeled with its binding status. No API key required.

### Tools

| Tool | Description |
|:---|:---|
| `ris_search_legislation` | Search consolidated federal, state, and municipal law as in force on a date (default today), plus English translations of selected laws |
| `ris_search_case_law` | Search case law in one court or tribunal per call, across 17 court codes |
| `ris_search_gazette` | Browse the federal, state, district, and municipal gazettes, with federal history auto-routed back to 1848 |
| `ris_search_drafts` | Search ministerial review drafts (Begutachtungsentwürfe) and government bills (Regierungsvorlagen) |
| `ris_search_announcements` | Search seven sectoral collections, from social-insurance notices to ministerial decrees and council-of-ministers minutes |
| `ris_lookup_citation` | Resolve one Austrian legal citation ("§ 6 DSG", "BGBl. I Nr. 165/1999", a Geschäftszahl, ECLI, Rechtssatz number, VwGH Rechtssatz by case number and ordinal ("Ra 2023/21/0160 RS 3"), or RIS ELI link) to its document |
| `ris_get_document` | Fetch one document as markdown, HTML, or XML, or just its rendition URLs, with its binding status |
| `ris_track_changes` | List every document added, changed, or deleted in one application within a date window |
| `ris_list_reference` | Look up RIS vocabularies offline, a whole table or one entry by code: applications, courts, states, ministries, gazette parts, citation formats, search syntax |

### Resources

| Resource | Description |
|:---|:---|
| `ris://document/{application}/{documentNumber}` | Markdown text of one RIS document |

The resource mirrors `ris_get_document`, so tool-only clients lose nothing.

## Capability reference

### `ris_search_legislation` <sub>tool</sub>

- Search by `query` (full text) or `title` (title, short title, or abbreviation such as "DSG"). `scope` is `federal` (default) or a Bundesland, `municipality` switches a state scope to municipal law (`Gr`, selected norms across 7 Bundesländer — none from Burgenland or Tirol), and `language: english` searches the ~138 English translations. `query` takes `UND`/`ODER`/`NICHT`, and on the English translations `AND`/`OR`/`NOT` instead
- For German searches, including municipal law, `in_force_as_of` defaults to today in Austria and is echoed as `appliedInForceAsOf`. Setting `include_all_versions: true` overrides an explicit date and names it in a notice. When filtering by an `entered_force_*` or `left_force_*` window, omit both `in_force_as_of` and `include_all_versions: true`. English translation searches reject `in_force_as_of` and ignore `include_all_versions`. Consolidated federal/state searches (`BrKons`/`LrKons`) also filter by `gazette_number` and `gazette_organ` (original or latest-change gazette within the active version filter)
- `section_type` applies only with `section_from` or `section_to`; without one it is ignored, with a notice (`Alle` excepted). For `section_type: "Artikel"` (explicit or inferred from stripped `Art.`/`Art`/`Artikel` prefixes), canonical uppercase Roman numerals (`1`–`3999` + optional single lowercase letter suffix, e.g. `"XLII"`, `"XIIIa"`) convert to Arabic with a notice, independently of `RIS_FOLD_INPUT_SPELLINGS` (`Anlage`, `Paragraph`, `Alle`, and lowercase Roman stay unconverted)
- A reversed decimal or converted Roman `Artikel` range (`section_from: "5a"`, `section_to: "5"`, or `section_from: "X"`, `section_to: "V"` with `section_type: "Artikel"`) returns zero hits without a RIS request. The notice gives the bounds in order
- Records carry `law_id` (filter on it for every section of a law), `section_label`, `abbreviation`, `keywords`, in-force dates, `eli`, `celex_references`, and `content_urls`. Consolidated records carry the cites that make up `promulgation` as `original_gazette`, `latest_change_gazette`, and `latest_change_relation`
- Read `beachte` before treating a provision as current. For example, ABGB § 11 has no end date, but RIS says the provision no longer has effect

---

### `ris_search_case_law` <sub>tool</sub>

- `court` is required, one code per call. Filter by `query`, cited `norm` ("DSG §1"), `case_number`, `decided_from`/`decided_to`, and `decision_type` (`headnote`, `full_text`, or `all`, the default). Court-specific filters include `court_name` (justiz), `state` (lvwg/uvs), and `collection_number` (vfgh/vwgh/uvs); one sent to the wrong court fails as `court_filter_mismatch`
- `include_decisions: true` adds `decisions[]` to justiz, vfgh, and verg headnotes: each decision's date, case number, link, and annotation. Off by default, since a long-standing justiz headnote can list over 200
- On `vfgh`, `vwgh`, `uvs` and `normenliste`, copy a phrase from `indexes` into `index`. Labels vary by court, so start with a number such as `10/10` or a word such as `Datenschutz`
- `norm` searches an article in any spelling ("Art. 6 DSGVO", "DSGVO Art6", "Artikel 6 MRK") under all three spellings RIS indexes, and the notice names the expression sent
- Records carry `case_numbers` (a headnote lists every decision it covers), `decision_date`, `ecli`, `norms_cited`, and `guiding_principle` on headnotes; justiz records add `legal_areas`, justiz decision texts `subject_areas` (Fachgebiete) and `reported_in` (the journals reporting the decision), justiz headnotes `rechtssatz_numbers`, and vwgh headnotes `rechtssatz_ordinal`. GBK opinions include the senate, discrimination ground, and conduct described by RIS when available
- `beachte` carries RIS source notes, including joined cases and commentary. VwGH decisions awaiting classification carry `evaluation_pending: true`. A `norm` search can miss them. The first page reports the court-wide count for recent windows when available
- `court: normenliste` returns indexed laws under `norm_index` instead of decisions

---

### `ris_search_gazette` <sub>tool</sub>

- `scope` is `federal` (default), a Bundesland, `district`, or `municipal`. Filter by `number`, `part`, `type`, `published_from`/`published_to`, `issuer`, `district_authority`, or `municipality`; state scopes also take `series` and `state_era`. For district or municipal entries, pass the Bundesland as `state`. Searching municipal Oberösterreich by state requires the municipality’s exact RIS spelling. In Niederösterreich’s `legacy` series, use `systematic_number` for a Gliederungszahl such as `0001/1-62`, optionally with `in_force_as_of`
- Federal queries are served from one era (BgblAuth 2004+, BgblPdf 1945–2003, BgblAlt 1848–1940), echoed as `servedApplication`; a date range spanning two eras fails as `cross_tier_range` with the dates to split at. `BgblAlt` (1848–1940) is metadata-only with no full text: narrow it with `title`, `number`, and `published_from`/`published_to` — passing `query` searches `Titel` (German operators `UND`/`ODER`/`NICHT`) when `title` is omitted, or is not applied when `title` is also set, with a notice
- Records carry `application` (the code `ris_get_document` takes with `document_number`, equal to `servedApplication`), `binding` (`authentic`, `historical_record`, `consolidated_informational`), `authentic_pdf_url` where one exists, `alex_url` (ÖNB scan) for 1848–1940, `celex_references` where applicable, and `promulgation` on federal entries from 1848–2003 and on district entries. District and municipal records carry the state when available. Municipal records can also identify the district and municipality. A municipal association is identified by `issuer`
- Where filed, `parliamentary_materials` links an act to its legislative history. BGBl. I Nr. 98/2025 pairs `Gesetzgebungsperiode: "XXVIII"` with `Regierungsvorlage: ["310"]`. Older federal gazettes carry chamber references as prose. State gazettes can include direct links

---

### `ris_search_drafts` <sub>tool</sub>

- `stage` is required: `review_drafts` (with `in_review_on`) or `government_bills` (2004+, with `decided_from`/`decided_to`); `ministry` accepts an abbreviation such as "BMF" or a full designation
- Records carry `review_start` and `review_deadline` or `decided`, `abbreviation` and `keywords` where RIS supplies them, plus `materials[]` (Erläuterungen, Textgegenüberstellung, Vorblatt/WFA, annexes) classified by `type`. Pass a `materials[].url` to `ris_get_document` to read one

---

### `ris_search_announcements` <sub>tool</sub>

- `collection` is required: `social_insurance`, `veterinary`, `court_rules`, `trade_exam_rules`, `health_structure_plans`, `ministerial_decrees`, or `council_minutes`. A filter its collection doesn't accept fails as `collection_filter_mismatch`, including `changed_since` on `social_insurance` and `veterinary`. `issuer` expands ministry ("BMF") and social-insurance carrier ("ÖGK") abbreviations
- Records carry `binding` (`authentic`, `administrative_directive`, or `preparatory`), `authentic_pdf_url`, and `document_url`, the only browsable view of council minutes and decrees
- Each collection adds its own metadata where RIS supplies it, such as `case_numbers`, `in_force_from`/`in_force_until`, `keywords`, `court_name`, `plan_state`, and `session_number`
- On `health_structure_plans`, `plan_type` without `plan_state` searches only the federal ÖSG, and a notice says so; set neither to search every plan

---

### `ris_lookup_citation` <sub>tool</sub>

- One `citation` per call, classified as a norm ("§ 6 DSG"), gazette number ("BGBl. I Nr. 165/1999", "BGBI.", spelled-out/screen-reader "Bundesgesetzblatt Teil eins, Nr. 165 aus 1999" / "Landesgesetzblatt Nr. 40 aus 2026" / "römisch" parts and `<n> aus <yyyy>`, "BGBl I 2018/24", "BGBl. I 1999 Nr. 165", "RGBl. 1916 Nr. 427"), case number ("VfGH G 13/2025"), ECLI, Justiz Rechtssatz number ("RS0022961"), VwGH headnote or dated cite ("Ra 2023/21/0160 RS 3", "2006/08/0319 E 19. Dezember 2007 RS 2"), collection number ("VfSlg 19.632/2012"), or RIS ELI link. A mark closing the sentence it was copied from ("§ 6 DSG.", "RS0022961;"), whole-citation outer parentheses ("(§ 6 Abs 1 DSG)", "(RS0022961)", parenthesized ELIs), and unmatched edge parentheses are dropped while balanced inner parentheses ("Art. 6 (1) B-VG", "(EU) 2016/679", "6 Ob 56/21k (22.1.2022)") stay intact. `kind` forces a route, `court` and `state` narrow it, and `in_force_as_of` pins a norm's version (default today)
- Returns `found`, `kind`, and a `record` in the matching search tool's shape, with `alternatives_count` when several documents matched. A miss returns `found: false` with `guidance` instead of an error
- A norm resolves to the cited law:
  - the law is matched as RIS files it ("§ 2 EStG" → EStG 1988 § 2; "AlVG 1977" → the AlVG, filed without its year; "VwGVG 2014 §28" → VwGVG § 28), canonical uppercase Roman Artikel convert to Arabic ("Art. XLII EGZPO", "Art. XIIIa EGZPO", "Art. V § 1 GGG"), on federal lookups without a `state` hint `"GFK"`, `"FlKonv"`, and `"Genfer Flüchtlingskonvention"` — alone or in parenthesized alias/title pairs such as `"Genfer Flüchtlingskonvention (GFK)"` or `"Konvention über die Rechtsstellung der Flüchtlinge (GFK)"` — map directly to `"Konvention über die Rechtsstellung der Flüchtlinge"`, and a long title is read by its short form ("StaatsanwaltschaftsG - StAG §35" → StAG § 35)
  - a title with its abbreviation can stand alone (`Verwaltungsgerichtsverfahrensgesetz (VwGVG)`), normalizing state markers under a `state` hint (`Tiroler Bauordnung 2022 (TBO 2022)`, `Bauordnung für Wien (BO)`) and year-bearing abbreviations carried in the short title (`Fremdenpolizeigesetz 2005 (FPG 2005)`). Exact pairs win on a literal provision search (`GlBG` over `B-GlBG`), non-exact literal hits (`Art. 5 Staatsgrundgesetz (StGG)`) fall back to pair-guarded ranking, and when a provision search misses because RIS indexes the long title only on § 0, the lookup checks both names there and retries the provision by law ID (reporting an absent provision with `include_all_versions: true`, or distinguishing duplicate articles such as `Art. 6 Konvention zum Schutze der Menschenrechte und Grundfreiheiten (EMRK)` by original publication)
  - a space can stand for a hyphen in a federal abbreviation ("IG L" → IG-L). Literal abbreviations rank first. An exact federal title ("Immissionsschutzgesetz – Luft") outranks a longer title containing it
  - sub-provisions are set aside, abbreviated or spelled out — Abs/Absatz, Z/Ziffer (including lettered forms like "Z 5b"), Nr, TP, lit/litera, sublit, Buchst., and Abschnitt/Abschn. (including compact "AbschnA"), each accepting an optional trailing `)` ("Abs 1)", "Z 1)", "lit. a)", "Abschnitt A)"), plus ordinal or numbered Satz/Halbsatz/Satzteil/Teilsatz/Fall/Teilstrich/Spiegelstrich/Gedankenstrich/Unterabsatz/Alternative/Variante (and HS/TS/UAbs), and parenthesized "(1)" ("Art. 6 (1) B-VG" → B-VG Art 6, "§ 28a Abs 1 fünfter Fall SMG" → SMG § 28a) — and an ordinal-led abbreviation reads like any other ("1. COVID-19-JuBG §1")
  - the spelled-out form RIS decision pages repeat each citation in reads like the short one ("Paragraph 61, Absatz 2, FPG" → FPG § 61, "Artikel 130, Absatz eins, Ziffer eins, B-VG" → B-VG Art 130)
  - a § cited with the Artikel it stands in resolves to that one ("Art. 5 § 1 GGG", "GGG Art. 5, § 1", "Art. 5 GGG, § 1" → GGG Art. 5 § 1, not Art. 1 § 1, while own-law comma items like "DSG Art. 2, § 28 VwGVG" stay separate); when `Art. X § Y` misses and no other `§ Y<letter>` of the same law was found, one conditional fallback checks `Art X` and accepts an exact match only when no hit of that law on the page carries `§` ("Art. 6 § 1 EMRK" resolves while "Art. 5 § 99 GGG" stays `found: false`). Prepositions, articles, and signals leading into a provision or explicit law-first norm ("gemäß § 6 DSG", "gemäß DSG § 6", "im Sinne des DSG § 6"), lowercase definite articles directly before the law ("§ 879 des ABGB", "Art. 6 Abs. 1 der DSGVO"), and genitive head-noun endings ("Bundes-Verfassungsgesetzes", "Strafgesetzbuchs", keeping nominative titles with an internal "des" such as "Gesetz zum Schutze des Hausrechtes" intact) are normalized before searching
  - a cited version is set aside ("ABGB idF BGBl I 2010/28 §988", "§ 9 BFA-VG in der Fassung BGBl. I Nr. 56/2018", "i.d.F.", "in der Stammfassung", "(zuletzt) geändert durch|mit", "novelliert durch|mit", "ABGB aF §140", ",aF", "a.F.", "a. F." → as in force on the requested date, never the amending act's gazette entry), with a note saying the cited version was not applied (bare provision-free titles carrying "in der Fassung" or "geändert durch" without a gazette stay intact); bare current-version markers ("idgF", "i.d.g.F.", "idjgF", "in der geltenden Fassung") drop without that note unless followed by an amending gazette (directly or across an article + generic act-kind noun or ordinal amending act, including inside `. `-chains); and a trailing promulgation gazette after a provision and a real law name ("§ 28 Abs. 1 VwGVG, BGBl. I Nr. 33/2013") is dropped from the title and offered in miss guidance.
  - when only the kind of act and the gazette identify the law (`§ 5 des Bundesgesetzes BGBl. Nr. 51/1991`, `§ 1 BG BGBl 1985/104`, optionally with the enactment date), lookup checks the original publication and rules out conflicting act types. It reports an unchecked enactment date separately from the effective date. If it cannot confirm a unique match, `auto` tries the gazette and names the unresolved provision. Forced `kind: "norm"` offers a gazette retry.
  - a list, range, or comma-joined entry resolves its first provision and names the rest. A comma can introduce another law ("AsylG 2005 § 8 Abs. 1, FPG § 52 Abs. 2"). A version clause can precede the next provision ("DSG § 6 i.d.g.F. und § 7"). The parser tracks the active law across joiners with or without a comma ("DSG §5 iVm B-VG, Art 9" → "B-VG Art 9"; "DSG § 5 iVm B-VG Art 9, Art 10" → "B-VG Art 9" and "B-VG Art 10"), keeps own-law section-first comma items verbatim ("DSG Art. 2, § 28 VwGVG, § 29" → "§ 28 VwGVG" and "VwGVG § 29"), carries an active Artikel onto later comma-joined `§` items ("GGG Art5 §1, §2" → "GGG Art 5 §2"), and preserves ordinal-led laws after joiners in `. `-chains ("DSG § 5 iVm 1. COVID-19-JuBG § 1"). `§§ 2 f AVRAG` starts at § 2. With a single `§`, `§ 2 f AVRAG` tries § 2f first. An attached letter stays a suffix, while `§§ 328ff BVergG 2006` means § 328 and following
  - federal law whose record names another act ("PassG-DV" for "PassG §14"), or a lettered section beside the cited one ("§ 62a" for "ApoG §62"), is never returned; a miss names it. A law RIS files under a longer name ("GVG-B 2005" for "GVG §5") is returned with a note naming it
- A law name the courts shorten to -G, -O, -OG, -V, or -VO ("PrivatstiftungsG §17"), when nothing else matched, is searched once more spelled out, and a hit counts only when title, cited year, and section all agree. A state marker before or after the name ("Krnt JagdG 2000") selects that state's law over a `state` hint. A law name with no Latin letter returns `found: false` without a RIS request
- An EU act RIS does not consolidate ("DSGVO Art32", "Art. 6 § 1 DSGVO", "RL 2006/123/EG", "VO (EG) 178/2002 Art3") returns `found: false` with its EUR-Lex link, without a RIS request (citing `Art X` when an Artikel is named)
- A gazette number without its part ("BGBl. Nr. 50/2025") comes back ambiguous, naming parts I, II, and III
- A string of several gazette cites, as a consolidated record's `promulgation` joins them ("BGBl. Nr. 267/1967 zuletzt geändert durch BGBl. I Nr. 17/2026"), resolves by its first cite and names the others; a first cite in a gazette the lookup does not read returns `found: false` without a search. A state organ carrying its Bundesland ("LGBlNÖ Nr. 72/2016") needs no `state` hint, and a disagreeing hint is reported as not applied
- An RIS ELI link (a consolidated-law or authentic-gazette record's `eli` or `document_url`, over `https` or `http`, with or without the scheme) resolves to the provision or entry it names, whatever version is in force; `in_force_as_of` and `state` don't apply. A path that spells a gazette cite (`/eli/bgbl/{I|II|III}/{year}/{number}`, `/eli/lgbl/{state}/{year}/{number}`, or `/eli/{bgbl|rgbl|stgbl|gbloe}/{year}/{number}` with no part, as before 1997) followed by nothing but date, language, or format segments resolves as that cite (`/eli/bgbl/II/2026/317`, `/eli/bgbl/1974/60`). Other `/eli/` layouts, including a provision's path cut before its document number (`/eli/bgbl/i/1999/165/A2P4`), return `found: false`, `kind: unknown`, without a request
- A Rechtssatz number ("RS0022961", "RIS-Justiz RS0022961 [T3]", "RW0001127") resolves to that headnote through Justiz whatever the `court` hint; a bracketed T number is not searched
- Include the decision date to distinguish cases that share a number (`VwGH 27.6.2022, Ra 2021/03/0328`, `6 Ob 56/21k (22.1.2022)`). On a headnote the lookup checks the linked decision for that number. The note says when RIS supplies no date to check
- Older privacy and equal-treatment file numbers such as `K121.246/0008-DSK/2007` and `GBK I/722/16` identify their courts. A leading `GZ` label can appear before a court prefix, after it, or after a leading decision date
- A VwGH Geschäftszahl may carry `E|B [VS] <date>` ("2006/08/0319 E 19. Dezember 2007 RS 2", "Ra 2021/03/0328 E VS 27. Juni 2022 RS 3", "Ra 2023/21/0101 B 09.02.2026") — validated offline for calendar validity and filtered by `decision_date` and `E`/`B` kind (`Erkenntnis`/`ErkenntnisVS`, `Beschluss`/`BeschlussVS`) before ranking or RS-ordinal selection — and/or a Rechtssatz ordinal ("Ra 2023/21/0160 RS 3", "86/07/0091, RS 7") resolving to that decision's headnote with that `rechtssatz_ordinal`, not the one whose ECLI ends in that number; a paragraph number ("Ra 2022/04/0049, Rz 31") is not searched and the decision text resolves
- A case number resolves only to a document that carries it: the decision text, then a Rechtssatz that decision leads, then one that lists it. Letter case and the spaces around a number's letters don't matter (RIS finds nothing for a number with a space on both sides of its dash), a trailing `ua` or `u.a.` is not searched, a number cited without its register word ("2026/03/0027" for "Ra 2026/03/0027") matches behind one stored as cited, and a cite joining several numbers needs all of them. A decision filed under several numbers ("LVwG-2025/49/1817-1 bis LVwG-2025/49/1828-1") resolves by each one it spells out. When no decision carries the number as written, its sheet number ("Ra 2026/03/0027-5", "W221 1436056-1/5E") is left off for one more search per court, and the note says so. A number with no digit returns `found: false` without a RIS request
- `include_decisions: true` adds `decisions[]` to a resolved headnote, as on `ris_search_case_law`
- A VwSlg cite VwGH stores in another shape ("VwSlg 0017 F/1947", "VwSlg. 1485 A/1950", "VwSlg 1809/50") resolves through one more search within the cited year

---

### `ris_get_document` <sub>tool</sub>

- Pass `document_number` exactly as RIS spells it. The tool recognizes numbers such as `NOR40248354` (BrKons) and `JJT_20140709_OGH0002_0020OB00067_14P0000_000` (Justiz). Supply `application` for an unrecognized number. An explicit application always wins. `urls_only` builds links without checking that the document exists.
- Alternatively, pass a record's `document_url` or `eli` (an ELI or `Dokument.wxe` web view identifies the document), a `content_urls` entry, or a draft's `materials[].url` as `document_url`. Leave off the punctuation closing the sentence. Choose `markdown` (default), `html`, `xml`, or `urls_only`.
- Every result carries `binding_status` and `authentic_pdf_url` where one exists. Where a PDF is the only rendition (district and municipal promulgations, court rules, party-transparency decisions, council minutes, and draft companions filed without HTML), `markdown` returns the text extracted from it: plain text with a `--- Page N of M ---` line before each page, `text_source: pdf`, and a notice naming the PDF. A scanned PDF with no text layer, one over 16 MiB, or one that cannot be fetched in time returns a notice with the usable URL instead of failing, as do `html` and `xml` there and the 1848–1940 gazettes, which have no PDF to read
- Markdown writes image references as absolute URLs on the content host. A rendition that is nothing but page images reads its PDF's text, and keeps the image URLs with a notice when the PDF has none
- In Markdown, `10^5` marks a raised exponent. Merged rows repeat the shared value. A `←` marks a column covered by the cell to its left
- Markdown over 40,000 bytes returns `kind: outline`; oversized §/Artikel/Anlage sections (> 40,000 B) split by inner headings (`<section> — <heading>`) or parts (`(Part n of N)`), while passing the unsplit parent name in `sections` still returns the whole section with a notice. `html` and `xml` over 40,000 bytes return `kind: link` with `byte_size` and `content_urls`, so read with `markdown`

---

### `ris_track_changes` <sub>tool</sub>

- `application` (any of the 39 codes) plus `changed_from`/`changed_to`; `include_deleted` adds removals, which no other tool reports
- Non-deleted rows carry `imported` (`Technisch.ImportTimestamp`, the History filter timestamp), `binding_status`, and `changed`/`published` where RIS records them (gazette, promulgation, sectoral, and PDF applications omit `Allgemein.Geaendert`); deletions set `deleted: true` with `deleted_at` (no `imported`)
- Changed consolidated-law and court records retain `beachte` when RIS provides it
- Law rows carry `section_label`, `law_id`, and `in_force_from`/`in_force_until` (no end date is not the same as in force now); decision rows (`Judikatur` + `Upts`) carry `case_numbers` and `decision_date`, `Sonstige` decrees/announcements (`Erlaesse`, `Avn`, `KmGer`, `PruefGewO`) carry `case_numbers` (no `decision_date`), and `Mrp`, `Avsv`, `Spg`, `Gr` carry neither

---

### `ris_list_reference` <sub>tool</sub>

- `topic` selects one of 17 static tables: applications, courts, states, decision types and kinds, issuing bodies, ministries, collections, stages, changed-since intervals, section types, gazette parts, law types, district authorities, justiz subject areas, search syntax, and citation formats
- `value` returns only the entries of the topic it names by code or a listed spelling ("BrKons", "BMJ", "ÖGK"), ignoring case
- Returns `summary` and `entries` (`value`, `label`, `details`) with no upstream call

---

### `ris://document/{application}/{documentNumber}` <sub>resource</sub>

- `text/markdown` of one document, addressed by `application` + `documentNumber` from a search or lookup result; same content as `ris_get_document` with `format: markdown`
- Applications that publish only a PDF return its extracted text in a fenced block with a note naming the PDF; the 1848–1940 gazettes and a PDF with no extractable text return a note pointing at the PDF or scan. Oversized text returns the outline, so use the tool to fetch an entry

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

RIS-specific:

- All 39 OGD applications: consolidated law, federal, state, district, and municipal gazettes, 17 court and tribunal collections, the lawmaking pipeline, and sectoral announcements
- Citations resolve through exact filters (section plus title, gazette number, Geschäftszahl, Sammlungsnummer) rather than keyword search
- Dates are `YYYY-MM-DD`; search tools page with `page` and `page_size` (1–100, served as pages of 10 or 20; default 20); an empty string (`""`) on an optional input reads as omitted, while whitespace-only text values are rejected
- A text filter RIS ignores (`!!!`) fails the search as `invalid_query`, naming the field, instead of returning unfiltered results; symbols RIS indexes (`§`, `%`, `&`) work
- `query` takes `UND`/`ODER`/`NICHT` on every German collection and `AND`/`OR`/`NOT` only on the English translations; neither set works in the other
- Typographic double quotes around a full-text phrase work like straight quotes. Write umlauts as in the source; one typed as a letter plus a combining mark, as PDFs and macOS can copy it, is read as the composed letter. RIS matches `ss` and `ß`, but `Aerztegesetz` can miss `Ärztegesetz`. Zero-hit searches suggest a spelling, and a norm lookup tries it after literal matches fail
- `sort_direction` without `sort_by` is ignored, with a notice naming the `sort_by` values
- Court, application, state, and ministry codes come from `ris_list_reference`
- Tool descriptions are English; titles, field values, and RIS error messages stay German

Agent-friendly output:

- Every record carries a typed binding status (`authentic`, `consolidated_informational`, `historical_record`, `decision`, `preparatory`, `administrative_directive`, `translation`)
- Paged results report `totalCount` and `truncated` and echo what the server applied, such as `appliedInForceAsOf` and `servedApplication`
- Typed error reasons (`court_filter_mismatch`, `cross_tier_range`, `invalid_query`, `document_not_found`, …) and zero-hit notices name the next call
- `rate_limited` carries `retryAfter` when supplied. Wait before retrying with fewer concurrent requests. `access_denied` and `endpoint_not_found` require an operator check

## Getting started

Connect to the hosted instance, no install:

```sh
claude mcp add --transport http ris-austria-mcp-server https://ris-austria.caseyjhand.com/mcp
```

Or run it locally:

```sh
claude mcp add ris-austria-mcp-server -- npx -y @cyanheads/ris-austria-mcp-server
```

For other clients, add this to the MCP config file:

```json
{
  "mcpServers": {
    "ris-austria-mcp-server": {
      "command": "npx",
      "args": ["-y", "@cyanheads/ris-austria-mcp-server"]
    }
  }
}
```

No API key is needed. For Docker or a source build, see [Running the server](#running-the-server).

## Configuration

| Variable | Description | Default |
|:---|:---|:---|
| `RIS_API_BASE_URL` | RIS OGD REST API base URL, an http or https URL. | `https://data.bka.gv.at/ris/api/v2.6` |
| `RIS_CONTENT_BASE_URL` | Document content host that rendition URLs are built on and documents are fetched from, an http or https URL. `https://www.ris.bka.gv.at` answers automated clients with a bot-check page. | `https://ogd.ris.bka.gv.at` |
| `RIS_CONTACT` | Contact string appended to the User-Agent. | none |
| `RIS_FOLD_INPUT_SPELLINGS` | Accept a court or application code in any letter case, a state by its German or English name, and leading `§`/`§§`/`Paragraph`/`Art.`/`Art`/`Artikel`/`Anl.`/`Anl`/`Anlage` prefixes on `ris_search_legislation` `section_from`/`section_to` (stripping the prefix in the handler and inferring `section_type` when unset). `false` disables all input folds (canonical uppercase Roman-to-Arabic Artikel conversion still runs unconditionally). | `true` |
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http`. | `stdio` |
| `MCP_HTTP_PORT` | HTTP server port. | `3010` |
| `MCP_SESSION_MODE` | HTTP session mode: `stateless`, `stateful`, or `auto`. | `stateless` |
| `MCP_AUTH_MODE` | Authentication: `none`, `jwt`, or `oauth`. | `none` |
| `MCP_LOG_LEVEL` | Log level (`debug`, `info`, `warning`, `error`, etc.). | `info` |
| `OTEL_ENABLED` | Enable [OpenTelemetry](https://github.com/cyanheads/mcp-ts-core/tree/main/docs/telemetry). | `false` |
| `MCP_USAGE_REPORTING` | **Off unless set to `true`.** Opt in to a daily summary of tool-call counts, failure types, and latency, sent to the server's author. Never includes argument values, results, or error messages. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports). | unset (off) |

See [`.env.example`](./.env.example) for the full list of optional overrides.

### Usage reports

Usage reports (telemetry) are **off by default**. Nothing is sent unless you set `MCP_USAGE_REPORTING=true`, and `DO_NOT_TRACK` is respected: any value other than `0`, `false`, `no`, or `off` keeps reports off.

When on, the server sends a summary to `https://telemetry.cyanheads.com/v1/reports` once a day and at shutdown: tool-call counts, failure types, latency, the server and runtime versions, OS, and CPU architecture. It identifies the install only by a keyed hash of a random ID and never includes argument values, results, error messages, environment values, or hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

## Running the server

### Local development

Requires [Bun v1.5.0](https://bun.sh/) or higher (or Node.js v24+).

- **Clone and install:**

  ```sh
  git clone https://github.com/cyanheads/ris-austria-mcp-server.git
  cd ris-austria-mcp-server && bun install
  ```

- **Build and run:**

  ```sh
  # One-time build
  bun run rebuild

  # Run the built server
  bun run start:stdio
  # or
  bun run start:http
  ```

- **Run checks and tests:**

  ```sh
  bun run devcheck   # Lint, format, typecheck, security
  bun run test       # Vitest test suite
  bun run lint:mcp   # Validate MCP definitions against spec
  ```

### Docker

```sh
docker run --rm -p 3010:3010 ghcr.io/cyanheads/ris-austria-mcp-server:latest
```

The image defaults to HTTP transport, stateless session mode, and logs to `/var/log/ris-austria-mcp-server`. To run it over stdio from an MCP client, use `"command": "docker"` with `"args": ["run", "-i", "--rm", "-e", "MCP_TRANSPORT_TYPE=stdio", "ghcr.io/cyanheads/ris-austria-mcp-server:latest"]`. To build locally, `docker build -t ris-austria-mcp-server .`; OpenTelemetry peer dependencies are installed by default — build with `--build-arg OTEL_ENABLED=false` to omit them.

## Project structure

| Directory | Purpose |
|:---|:---|
| `src/index.ts` | `createApp()` entry point — registers tools and resources. |
| `src/config` | Optional RIS endpoint, contact, and input-fold configuration, parsed with Zod. |
| `src/mcp-server/tools` | Tool definitions (`*.tool.ts`). |
| `src/mcp-server/resources` | Resource definitions (`*.resource.ts`). |
| `src/services/ris` | RIS request building, HTTP access, normalization, and static reference data. |
| `docs/design.md` | Design notes: tool surface, service spec, live-confirmed RIS API reference. |
| `tests/` | Unit and integration tests mirroring `src/`. |
| `framework-skills/` | Development skills synced from `@cyanheads/mcp-ts-core`. |

## Development guide

See [`CLAUDE.md`](./CLAUDE.md) / [`AGENTS.md`](./AGENTS.md) for development guidelines and architectural rules. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Use `ctx.log` for request-scoped logging, `ctx.state` for tenant-scoped storage
- Register new tools and resources via `createApp()` in `src/index.ts`
- Wrap the RIS API: validate raw → normalize to domain type → return output schema; never fabricate missing fields

## Contributing

Issues are welcome. Run checks and tests before submitting:

```sh
bun run devcheck
bun run test
```

## License

Apache-2.0 — see [LICENSE](./LICENSE) for details.

RIS OGD data is [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/deed.de) (attribution: RIS, Bundeskanzleramt Österreich). The underlying legal texts are copyright-free official works. Only the authentic, amtssignierte gazette wording is legally binding — consolidated RIS text is informational.
