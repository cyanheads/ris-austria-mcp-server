# Changelog

All notable changes to this project. Each entry links to its full per-version file in [changelog/](changelog/).

## [0.6.17](changelog/0.6.x/0.6.17.md) — 2027-01-02

Citation lookup keeps dotted and comma titles intact across chains and resolves paired Title (Abbr) variations. Bare 1920–1934 bgb and suffixed BgblAlt IDs infer BgblAlt.

## [0.6.16](changelog/0.6.x/0.6.16.md) — 2026-12-30

Citation lookup finds provisions by full law title or original gazette. Recognized RIS document numbers work without an application code.

## [0.6.15](changelog/0.6.x/0.6.15.md) — 2026-12-29

Fix ris_lookup_citation norm parsing for non-comma law switches, change clauses and dotted a.F./n.F. markers, generic act-kind gazettes, parenthesized Refugee Convention aliases, own-law Art. N, § M splits, and ordinal-led laws after joiners.

## [0.6.14](changelog/0.6.x/0.6.14.md) — 2026-12-29

Citation lookup adds spelled-out gazettes, version-clause and promulgation-gazette routing, outer parentheses, genitive titles, Art. X § Y fallback, and GFK/FlKonv aliases; lookup and legislation search now convert canonical Roman Artikel to Arabic.

## [0.6.13](changelog/0.6.x/0.6.13.md) — 2026-12-28

Citation lookup reads spelled-out provisions, more dotted and compact forms, and decomposed umlauts, which the search filters now compose too.

## [0.6.12](changelog/0.6.x/0.6.12.md) — 2026-12-28

Accept empty optional inputs as omitted across all nine tools and strip extended Austrian sub-provisions in citation lookup.

## [0.6.11](changelog/0.6.x/0.6.11.md) — 2026-12-26

Citation lookup again resolves the first section in compact ranges such as § 1 Abs 1-3 DSG.

## [0.6.10](changelog/0.6.x/0.6.10.md) — 2026-12-23

Accept limit as a page_size alias, fix provision-list and dated-GZ citation lookup, and surface Bundesrat objection materials.

## [0.6.9](changelog/0.6.x/0.6.9.md) — 2026-12-22

Citation lookup distinguishes section suffixes from lists and checks dates against the cited decision.

## [0.6.8](changelog/0.6.x/0.6.8.md) — 2026-12-21

ris_lookup_citation finds the same federal law for Immissionsschutzgesetz – Luft §1, IG L §1 and IG-L §1.

## [0.6.7](changelog/0.6.x/0.6.7.md) — 2026-12-16

ris_lookup_citation returns the cited law and section instead of another one (PassG §14 no longer returns PassG-DV), finds joined case numbers by each number again, resolves a case number cited with its sheet number (Ra 2026/03/0027-5), and reads citations and links copied with a closing full stop.

## [0.6.6](changelog/0.6.x/0.6.6.md) — 2026-12-15

Search tools refuse a text filter RIS ignores and name inputs they ignored, citation lookup matches only the cited case number and reads shortened law titles, headnotes list their decisions with include_decisions, and ris_list_reference returns one entry by value.

## [0.6.5](changelog/0.6.x/0.6.5.md) — 2026-12-10

Filter Austrian district and municipal gazettes by state and search legacy Niederösterreich by classification or date in force.

## [0.6.4](changelog/0.6.x/0.6.4.md) — 2026-12-06

Split oversized §/Artikel/Anlage sections in ris_get_document, resolve VwGH dated E/B and year-before-Nr. gazette cites, add consolidated-law gazette filters and section-prefix folding, fix Gr states, BgblAlt queries, and History fields, and wire opt-in usage reports.

## [0.6.3](changelog/0.6.x/0.6.3.md) — 2026-11-29

ris_lookup_citation resolves a VwGH Rechtssatz by case number and ordinal, ris_get_document outlines oversized documents by their own headings and keeps a translation's provisions whole, Justiz records carry subject_areas and reported_in, and a RIS redirect loop is reported as not worth retrying.

## [0.6.2](changelog/0.6.x/0.6.2.md) — 2026-11-09

ris_get_document reads RIS ELI and web-view links, ris_lookup_citation resolves ELIs, Rechtssatz numbers, and multi-cite gazette strings, records gain gazette and Rechtssatz fields, court and application codes fold from any case, and a norm article is searched under every spelling RIS indexes.

## [0.6.1](changelog/0.6.x/0.6.1.md) — 2026-10-30

ris_get_document reads the text of PDF-only documents and image-only renditions, ris_lookup_citation checks a VfSlg/VwSlg cite's year, and the six search tools answer reversed date windows locally and disclose undated rows.

## [0.6.0](changelog/0.6.x/0.6.0.md) — 2026-10-28

Publishes the ris-austria-guide Agent Skill over MCP as skill://ris-austria-guide/SKILL.md, adds the Agent Plugins root manifests, and moves to mcp-ts-core 0.13.18, whose HTTP transport no longer retains memory per request.

## [0.5.5](changelog/0.5.x/0.5.5.md) — 2026-10-25

Every tool's content[] escapes RIS-authored text, so multi-line titles no longer break headings or open lists; ris_lookup_citation resolves more norm cite shapes (cited years RIS omits, idF clauses, short forms after a long title, EU act numbers) and chained searches share one search budget.

## [0.5.4](changelog/0.5.x/0.5.4.md) — 2026-10-24

ris_get_document and the document resource read from ogd.ris.bka.gv.at, since www.ris.bka.gv.at answers automated clients with a bot-check page (now a non-retryable content_host_blocked); ris_lookup_citation reads more norms_cited shapes, period-joined OGH norms included, and answers EC Treaty cites as EU misses.

## [0.5.3](changelog/0.5.x/0.5.3.md) — 2026-10-24

ris_lookup_citation decides EU-act cites offline with EUR-Lex guidance and resolves comma-joined VfGH norms; page_size accepts 1–100; draft and track-changes records gain review_start, abbreviation, keywords, and in_force_from/in_force_until; celex_references keeps only CELEX numbers.

## [0.5.2](changelog/0.5.x/0.5.2.md) — 2026-10-17 · 🛡️ Security

ris_lookup_citation resolves ECLIs, court-prefixed and year-first cites, picks the cited document instead of the first hit, and parses citations in linear time; records gain abbreviation, keywords, CELEX, and decree fields; state parameters take German names; the server sends instructions.

## [0.5.1](changelog/0.5.x/0.5.1.md) — 2026-10-08

Framework ^0.13.6 → ^0.13.14: error envelopes carry a request ID and drop stack traces, request context, and rootCause; tool arguments sent as numeric or boolean strings, lone strings for arrays, or null optionals are repaired instead of rejected; registry npm entries launch via npx; the Docker image installs dependencies on the build platform.

## [0.5.0](changelog/0.5.x/0.5.0.md) — 2026-09-24 · ⚠️ Breaking

ris_get_document returns over-budget html/xml as kind: link and accepts ogd.ris.bka.gv.at URLs; search tools reject blank text filters and page sizes above 20; issuer filters resolve the 2025 ministries and social-insurance carrier abbreviations.

## [0.4.4](changelog/0.4.x/0.4.4.md) — 2026-09-19

ris_list_reference escapes backslashes before table pipes, a CodeQL workflow runs on every push and PR, and the server adopts mcp-ts-core 0.13.6's session-mode and retry-budget APIs.

## [0.4.3](changelog/0.4.x/0.4.3.md) — 2026-09-13

Upstream 5xx classification moves to the framework, a 501 no longer retries, a caller disconnect reports RequestCancelled, and the RIS endpoint overrides are declared in the registry and install metadata.

## [0.4.2](changelog/0.4.x/0.4.2.md) — 2026-08-24

Adopts MCP SDK v2 with 2026-07-28 compatibility, strict root tool inputs, cache hints, and current error envelopes.

## [0.4.1](changelog/0.4.x/0.4.1.md) — 2026-07-31

ris_get_document now outlines heading-free markdown that overflows the byte budget into retrievable byte windows, instead of returning it whole at any size; also fixes a join bug in multi-section retrieval.

## [0.4.0](changelog/0.4.x/0.4.0.md) — 2026-07-31 · ⚠️ Breaking

ris_search_drafts materials collapses to one URL per companion; ris_get_document now accepts every companion filename shape RIS publishes, not only its newest one.

## [0.3.0](changelog/0.3.x/0.3.0.md) — 2026-07-31

ris_search_drafts surfaces a draft's companion documents and both it and ris_search_announcements gain the RIS web view; ris_get_document fetches a companion by URL and its outline budget is re-derived to 40,000 bytes.

## [0.2.7](changelog/0.2.x/0.2.7.md) — 2026-07-31

Search-tool rejections now name the caller's own parameter and value instead of internal service identifiers and RIS application codes, and an out-of-range page leads the recovery hint on all five search tools.

## [0.2.6](changelog/0.2.x/0.2.6.md) — 2026-07-31

ris_lookup_citation now sends VwGH's labelled Sammlungsnummer form for collection citations, falls back to a Bundesland's legacy Lgbl gazette series on a pre-e-Recht citation, and composes gazette miss guidance per route instead of one shared string.

## [0.2.5](changelog/0.2.x/0.2.5.md) — 2026-07-26

ris_search_gazette rejects federal date ranges spanning more than one Bundesgesetzblatt era tier instead of silently serving only the earlier one, and the federal zero-hit notice no longer attributes BgblAlt's coverage floor and metadata-only caveat to BgblPdf results.

## [0.2.4](changelog/0.2.x/0.2.4.md) — 2026-07-26

ris_lookup_citation rejects impossible calendar dates and the normenliste court hint as input errors instead of reporting them as citation misses, Artikel miss guidance now carries section_type into the retry recipe, and the vwgh/justiz Geschäftszahl reference examples are replaced with citations that resolve.

## [0.2.3](changelog/0.2.x/0.2.3.md) — 2026-07-26

ris_search_case_law surfaces normenliste law identity plus cross-court indexes/state/note, ris_search_legislation surfaces English-translation provenance, and the search retry budget no longer exceeds the client's request deadline on a slow upstream.

## [0.2.2](changelog/0.2.x/0.2.2.md) — 2026-07-26

ris_get_document: malformed document_url escapes, duplicated screen-reader citations, and unmatched section selectors now surface their real outcome instead of falling back silently.

## [0.2.1](changelog/0.2.x/0.2.1.md) — 2026-07-26

Schema-valid rejections, generic upstream 5xx, and slow content renders now carry the declared error contract instead of a bare undocumented code.

## [0.2.0](changelog/0.2.x/0.2.0.md) — 2026-07-16 · ⚠️ Breaking

ris_search_gazette's include_non_authentic boolean is removed and replaced by an explicit state_era: 'current' | 'legacy' selector; un-migrated callers silently get authentic results instead of an error.

## [0.1.7](changelog/0.1.x/0.1.7.md) — 2026-07-15

RIS's HTTP 500 for a rejected input parameter (e.g. an out-of-range page) now surfaces as a typed client error with RIS's own message instead of an opaque InternalError, fixed once for all six search-shaped tools; plus tool-description and error-contract-prose corrections.

## [0.1.6](changelog/0.1.x/0.1.6.md) — 2026-07-09

A public hosted instance is now available at https://ris-austria.caseyjhand.com/mcp, reachable over Streamable HTTP with no install. Advertised via the server.json remotes array and documented in the README.

## [0.1.5](changelog/0.1.x/0.1.5.md) — 2026-07-09

First public release — published to npm, the MCP Registry, and GHCR. README adds install badges (Claude Desktop, Cursor, VS Code), npm and Docker header badges, and an npm-first Getting started section.

## [0.1.4](changelog/0.1.x/0.1.4.md) — 2026-07-09

ris_get_document's document_url mode now rejects content-attachment / non-rendition URLs (Materialien_…, Anlagen_…, or a file whose stem doesn't match the document number) with an unsupported_url error instead of silently fetching the main document.

## [0.1.3](changelog/0.1.x/0.1.3.md) — 2026-07-09

ris_lookup_citation now parses abbreviation-first norm citations (e.g. DSG §1, DSGVO Art32), including trailing sub-provisions and multi-token abbreviations, so ris_search_case_law's norms_cited output round-trips into citation lookup.

## [0.1.2](changelog/0.1.x/0.1.2.md) — 2026-07-09

ris_get_document returns a retrievable §/Artikel/Anlage section outline for oversized documents instead of truncating, with a sections re-call for selective retrieval; the ris://document/... resource degrades the same way.

## [0.1.1](changelog/0.1.x/0.1.1.md) — 2026-07-09

Content-parity fixes for ris_track_changes and ris_search_case_law; mcp-ts-core ^0.10.14; Bun supply-chain install guard (minimumReleaseAge + Socket scanner).

## [0.1.0](changelog/0.1.x/0.1.0.md) — 2026-07-05

Initial release — a keyless MCP server over Austria's RIS OGD REST API v2.6: 9 tools + 1 resource spanning all 39 RIS applications, with binding-status labeling, era-tier gazette routing, and a deterministic citation resolver.
