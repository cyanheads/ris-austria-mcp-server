# ris-austria-mcp-server - Directory Structure

Generated on: 2026-12-29 17:04:12

```text
ris-austria-mcp-server/
├── .claude-plugin/
│   └── plugin.json
├── .codex-plugin/
│   ├── mcp.json
│   └── plugin.json
├── .github/
│   ├── ISSUE_TEMPLATE/
│   │   ├── bug_report.yml
│   │   ├── config.yml
│   │   └── feature_request.yml
│   ├── workflows/
│   │   └── codeql.yml
│   ├── CODE_OF_CONDUCT.md
│   ├── CONTRIBUTING.md
│   ├── FUNDING.yml
│   └── SECURITY.md
├── .vscode/
│   ├── extensions.json
│   └── settings.json
├── changelog/
│   ├── 0.1.x/
│   ├── 0.2.x/
│   ├── 0.3.x/
│   ├── 0.4.x/
│   ├── 0.5.x/
│   ├── 0.6.x/
│   └── template.md
├── docs/
│   └── design.md
├── framework-skills/
│   ├── add-app-tool/
│   │   └── SKILL.md
│   ├── add-prompt/
│   │   └── SKILL.md
│   ├── add-resource/
│   │   └── SKILL.md
│   ├── add-service/
│   │   └── SKILL.md
│   ├── add-skill/
│   │   └── SKILL.md
│   ├── add-test/
│   │   └── SKILL.md
│   ├── add-tool/
│   │   └── SKILL.md
│   ├── api-auth/
│   │   └── SKILL.md
│   ├── api-canvas/
│   │   └── SKILL.md
│   ├── api-config/
│   │   └── SKILL.md
│   ├── api-context/
│   │   └── SKILL.md
│   ├── api-errors/
│   │   └── SKILL.md
│   ├── api-linter/
│   │   └── SKILL.md
│   ├── api-mirror/
│   │   └── SKILL.md
│   ├── api-services/
│   │   ├── references/
│   │   │   ├── graph.md
│   │   │   ├── llm.md
│   │   │   └── speech.md
│   │   └── SKILL.md
│   ├── api-telemetry/
│   │   └── SKILL.md
│   ├── api-testing/
│   │   └── SKILL.md
│   ├── api-utils/
│   │   ├── references/
│   │   │   ├── formatting.md
│   │   │   ├── parsing.md
│   │   │   └── security.md
│   │   └── SKILL.md
│   ├── api-workers/
│   │   └── SKILL.md
│   ├── code-simplifier/
│   │   └── SKILL.md
│   ├── design-mcp-server/
│   │   └── SKILL.md
│   ├── field-test/
│   │   └── SKILL.md
│   ├── git-wrapup/
│   │   └── SKILL.md
│   ├── maintenance/
│   │   └── SKILL.md
│   ├── orchestrations/
│   │   ├── workflows/
│   │   │   ├── field-test-fix.md
│   │   │   ├── fix-wrapup-release.md
│   │   │   ├── greenfield-build.md
│   │   │   └── maintenance-release.md
│   │   └── SKILL.md
│   ├── polish-docs-meta/
│   │   ├── references/
│   │   │   ├── agent-protocol.md
│   │   │   ├── package-meta.md
│   │   │   ├── readme.md
│   │   │   └── server-json.md
│   │   └── SKILL.md
│   ├── release-and-publish/
│   │   └── SKILL.md
│   ├── release-pr-review/
│   │   └── SKILL.md
│   ├── report-issue-framework/
│   │   └── SKILL.md
│   ├── report-issue-local/
│   │   └── SKILL.md
│   ├── security-pass/
│   │   └── SKILL.md
│   ├── setup/
│   │   └── SKILL.md
│   ├── techniques/
│   │   ├── references/
│   │   │   └── outline-on-overflow.md
│   │   └── SKILL.md
│   └── tool-defs-analysis/
│       └── SKILL.md
├── scripts/
│   ├── build-changelog.ts
│   ├── build.ts
│   ├── check-dependency-specifiers.ts
│   ├── check-docs-sync.ts
│   ├── check-framework-antipatterns.ts
│   ├── check-skill-versions.ts
│   ├── check-skills-sync.ts
│   ├── clean-mcpb.ts
│   ├── clean.ts
│   ├── devcheck.ts
│   ├── install-otel.ts
│   ├── lint-mcp.ts
│   ├── lint-packaging.ts
│   ├── list-skills.ts
│   ├── refresh-ris-municipalities.ts
│   ├── release-github.ts
│   └── tree.ts
├── skills/
│   └── ris-austria-guide/
│       └── SKILL.md
├── src/
│   ├── config/
│   │   └── server-config.ts
│   ├── mcp-server/
│   │   ├── resources/
│   │   │   └── definitions/
│   │   │       └── ris-document.resource.ts
│   │   └── tools/
│   │       └── definitions/
│   │           ├── _dropped-filters.ts
│   │           ├── _merged-tables.ts
│   │           ├── _shared.ts
│   │           ├── ris-get-document.tool.ts
│   │           ├── ris-list-reference.tool.ts
│   │           ├── ris-lookup-citation.tool.ts
│   │           ├── ris-search-announcements.tool.ts
│   │           ├── ris-search-case-law.tool.ts
│   │           ├── ris-search-drafts.tool.ts
│   │           ├── ris-search-gazette.tool.ts
│   │           ├── ris-search-legislation.tool.ts
│   │           └── ris-track-changes.tool.ts
│   ├── services/
│   │   └── ris/
│   │       ├── reference/
│   │       │   ├── applications.ts
│   │       │   ├── changed-since-intervals.ts
│   │       │   ├── citation-formats.ts
│   │       │   ├── collections.ts
│   │       │   ├── courts.ts
│   │       │   ├── decision-kinds.ts
│   │       │   ├── decision-types.ts
│   │       │   ├── district-authorities.ts
│   │       │   ├── gazette-parts.ts
│   │       │   ├── index.ts
│   │       │   ├── issuing-bodies.ts
│   │       │   ├── justiz-subject-areas.ts
│   │       │   ├── law-types.ts
│   │       │   ├── ministries.ts
│   │       │   ├── municipal-gazette-names.ts
│   │       │   ├── search-syntax.ts
│   │       │   ├── section-types.ts
│   │       │   ├── stages.ts
│   │       │   └── states.ts
│   │       ├── case-number.ts
│   │       ├── closing-marks.ts
│   │       ├── compose-text.ts
│   │       ├── document-link.ts
│   │       ├── law-title.ts
│   │       ├── normalizer.ts
│   │       ├── parliamentary-materials.ts
│   │       ├── request-builder.ts
│   │       ├── ris-service.ts
│   │       ├── spelled-gazette.ts
│   │       ├── sub-provisions.ts
│   │       └── types.ts
│   └── index.ts
├── tests/
│   ├── config/
│   │   └── server-config.test.ts
│   ├── fixtures/
│   │   └── ris/
│   │       ├── case-numbers.json
│   │       ├── document-avsv-images.html
│   │       ├── document-begut-companion-text-layer.pdf
│   │       ├── document-begut-f2f0af89-erl.html
│   │       ├── document-begut-nutzdaten.xml
│   │       ├── document-bgblauth-2012-i-51.html
│   │       ├── document-bgblauth-2018-i-24.html
│   │       ├── document-bgblauth-ordinals.html
│   │       ├── document-brkons-absatz-lists.html
│   │       ├── document-brkons-merged.html
│   │       ├── document-brkons-sr-only.html
│   │       ├── document-erv-1962-235.html
│   │       ├── document-erv-1979-140-indented.html
│   │       ├── document-erv-1999-1-165-articles.html
│   │       ├── document-lgblauth-wi-20261109-40.html
│   │       ├── document-no-text-layer.pdf
│   │       ├── document-regv-artikel-sections.html
│   │       ├── document-regv-image-only-companion.html
│   │       ├── error-500-fulltext-landesrecht.json
│   │       ├── error-500-fulltext-wildcard.json
│   │       ├── error-500-page-overflow.json
│   │       ├── error-500-unknown-application.json
│   │       ├── error-500-vbl-invalid-state.json
│   │       ├── error-503-security-check.html
│   │       ├── error-client.json
│   │       ├── history-brkons.json
│   │       ├── history-gr.json
│   │       ├── history-justiz.json
│   │       ├── history-lrkons.json
│   │       ├── history-vwgh.json
│   │       ├── history-with-deleted.json
│   │       ├── search-avn.json
│   │       ├── search-avsv.json
│   │       ├── search-begut-ogd.json
│   │       ├── search-begut-review-window.json
│   │       ├── search-begut.json
│   │       ├── search-bgblalt-1-1918.json
│   │       ├── search-bgblalt-1-1920.json
│   │       ├── search-bgblalt-1-1930.json
│   │       ├── search-bgblalt-1-1938.json
│   │       ├── search-bgblalt-189-1902.json
│   │       ├── search-bgblalt-33-1868.json
│   │       ├── search-bgblalt.json
│   │       ├── search-bgblauth-158-2020-einspruch.json
│   │       ├── search-bgblauth-2004-01.json
│   │       ├── search-bgblauth-24-2018-part1.json
│   │       ├── search-bgblauth-24-2018-part2.json
│   │       ├── search-bgblauth-317-2026-part2.json
│   │       ├── search-bgblauth-33-2013-part1.json
│   │       ├── search-bgblauth-50-2025-part1.json
│   │       ├── search-bgblauth-50-2025.json
│   │       ├── search-bgblauth-56-2018-part1.json
│   │       ├── search-bgblauth-70-2024-part1.json
│   │       ├── search-bgblauth-celex.json
│   │       ├── search-bgblpdf-1-1945.json
│   │       ├── search-bgblpdf-165-1999-part1.json
│   │       ├── search-bgblpdf-194-1961.json
│   │       ├── search-bgblpdf-2003-12.json
│   │       ├── search-bgblpdf-267-1967.json
│   │       ├── search-bgblpdf-35-1997-part2.json
│   │       ├── search-bgblpdf-50-1999.json
│   │       ├── search-bgblpdf-celex.json
│   │       ├── search-brkons-abgb-section-879.json
│   │       ├── search-brkons-aerztegesetz-1998-section-3.json
│   │       ├── search-brkons-alvg-1977.json
│   │       ├── search-brkons-apog-section-62.json
│   │       ├── search-brkons-asylg-section-1.json
│   │       ├── search-brkons-asylg-section-3.json
│   │       ├── search-brkons-aufenthaltsgesetz-section-6.json
│   │       ├── search-brkons-ausstrg-section-43.json
│   │       ├── search-brkons-avg-section-1.json
│   │       ├── search-brkons-avg-section-13.json
│   │       ├── search-brkons-bfa-vg-section-21.json
│   │       ├── search-brkons-bfa-vg-section-9.json
│   │       ├── search-brkons-bvg-article-10.json
│   │       ├── search-brkons-bvg-article-130.json
│   │       ├── search-brkons-bvg-article-140.json
│   │       ├── search-brkons-bvwgg-section-1.json
│   │       ├── search-brkons-bwg-section-70.json
│   │       ├── search-brkons-celex.json
│   │       ├── search-brkons-dsg-section-1-as-of-1995.json
│   │       ├── search-brkons-dsg-section-1.json
│   │       ├── search-brkons-dsg-section-6.json
│   │       ├── search-brkons-egjn-article-9.json
│   │       ├── search-brkons-egvg-article-3.json
│   │       ├── search-brkons-egzpo-article-13a.json
│   │       ├── search-brkons-egzpo-article-17.json
│   │       ├── search-brkons-egzpo-article-42.json
│   │       ├── search-brkons-emrk-article-6.json
│   │       ├── search-brkons-emrk-article-8.json
│   │       ├── search-brkons-estg-section-2.json
│   │       ├── search-brkons-estg-section-3.json
│   │       ├── search-brkons-gesundheitstelematikgesetz-section-24b.json
│   │       ├── search-brkons-gewo-section-1.json
│   │       ├── search-brkons-ggg-article-5.json
│   │       ├── search-brkons-ggg-section-1.json
│   │       ├── search-brkons-ggg-section-2.json
│   │       ├── search-brkons-gspg-section-2.json
│   │       ├── search-brkons-gvg-section-5.json
│   │       ├── search-brkons-kfg-section-1.json
│   │       ├── search-brkons-kschg-section-5.json
│   │       ├── search-brkons-msv-section-7.json
│   │       ├── search-brkons-multi.json
│   │       ├── search-brkons-nor12009176.json
│   │       ├── search-brkons-nor12017691.json
│   │       ├── search-brkons-nor12029618.json
│   │       ├── search-brkons-nor40212006.json
│   │       ├── search-brkons-notariatsordnung-section-1.json
│   │       ├── search-brkons-orf-g.json
│   │       ├── search-brkons-partg-section-2.json
│   │       ├── search-brkons-passg-section-14.json
│   │       ├── search-brkons-passgesetz-section-14.json
│   │       ├── search-brkons-praemien-section-2.json
│   │       ├── search-brkons-privatstiftungsgesetz-section-17.json
│   │       ├── search-brkons-refugee-conv-article-1.json
│   │       ├── search-brkons-refugee-conv-article-33.json
│   │       ├── search-brkons-registergesetz-section-2.json
│   │       ├── search-brkons-smg-section-28a.json
│   │       ├── search-brkons-stgb-section-1.json
│   │       ├── search-brkons-telekommunikationsgesetz-section-107.json
│   │       ├── search-brkons-tkg-section-5.json
│   │       ├── search-brkons-ugb-section-1.json
│   │       ├── search-brkons-ustg-section-1.json
│   │       ├── search-brkons-vstg-section-1.json
│   │       ├── search-brkons-vvg-section-2.json
│   │       ├── search-brkons-vwgvg-section-28.json
│   │       ├── search-brkons-weg-section-1.json
│   │       ├── search-bvb.json
│   │       ├── search-bvwg-w213-2337298-1.json
│   │       ├── search-dsk-gz-trailing-space.json
│   │       ├── search-ecli-bvwg-w213-2337298-1.json
│   │       ├── search-ecli-ogh-6ob236-23h.json
│   │       ├── search-ecli-vfgh-g13-2025.json
│   │       ├── search-ecli-vwgh-ra-2025-07-0289.json
│   │       ├── search-erlaesse-befoerderungszuschuss.json
│   │       ├── search-erlaesse.json
│   │       ├── search-erv-translations.json
│   │       ├── search-gbk-i-135-14.json
│   │       ├── search-gra.json
│   │       ├── search-gz-array.json
│   │       ├── search-justiz-1ob948-52-both.json
│   │       ├── search-justiz-6ob236-23h-both.json
│   │       ├── search-justiz-gz-joined.json
│   │       ├── search-justiz-rli0000012.json
│   │       ├── search-justiz-rs0022961.json
│   │       ├── search-justiz-rs0103570-no-decisions.json
│   │       ├── search-justiz-rs0133704.json
│   │       ├── search-justiz-rw0001127.json
│   │       ├── search-kmger.json
│   │       ├── search-lgbl-59-1995-steiermark.json
│   │       ├── search-lgblauth-10-2014-kaernten.json
│   │       ├── search-lgblauth-103-2026-salzburg.json
│   │       ├── search-lgblauth-40-2026-wien.json
│   │       ├── search-lgblauth.json
│   │       ├── search-lgblno.json
│   │       ├── search-lrkons-abkuerzung.json
│   │       ├── search-lrkons-baug-steiermark-section-5.json
│   │       ├── search-lrkons-bo-wien-section-1.json
│   │       ├── search-lrkons-jagdgesetz-kaernten-section-61.json
│   │       ├── search-lrkons-lno40026933.json
│   │       ├── search-lrkons-lno40086080.json
│   │       ├── search-lrkons-raumordnungsgesetz-tirol-section-2.json
│   │       ├── search-lrkons-stmk-baug-section-5.json
│   │       ├── search-lvwg-rechtssatz.json
│   │       ├── search-lvwg-tirol.json
│   │       ├── search-mrp.json
│   │       ├── search-normenliste-dsg.json
│   │       ├── search-pruefgewo.json
│   │       ├── search-regv-abkuerzung.json
│   │       ├── search-regv.json
│   │       ├── search-spg.json
│   │       ├── search-upts-2020-0-239-485.json
│   │       ├── search-upts-section-sign.json
│   │       ├── search-upts-single.json
│   │       ├── search-vbl.json
│   │       ├── search-verg-headnote.json
│   │       ├── search-vfgh-e3174-2026-both.json
│   │       ├── search-vfgh-e3591-2025-percent.json
│   │       ├── search-vfgh-g13-2025-both.json
│   │       ├── search-vfgh-gz-joined.json
│   │       ├── search-vfgh-vfslg-11-both.json
│   │       ├── search-vfgh-vfslg-17898-both.json
│   │       ├── search-vfgh-vfslg-19632-both.json
│   │       ├── search-vfgh-vfslg-35-both.json
│   │       ├── search-vfgh-vfslg-60-both.json
│   │       ├── search-vfgh-vfslg-8-both.json
│   │       ├── search-vfgh.json
│   │       ├── search-vwgh-2026-03-0027-both.json
│   │       ├── search-vwgh-94-06-0004-both.json
│   │       ├── search-vwgh-collection-span.json
│   │       ├── search-vwgh-ra-2023-21-0160-both.json
│   │       ├── search-vwgh-ra-2025-07-0289-both.json
│   │       ├── search-vwgh-vwslg-18000-a.json
│   │       ├── search-vwgh-vwslg-1809.json
│   │       ├── search-vwgh-vwslg-2524-a.json
│   │       ├── search-vwgh-vwslg-296.json
│   │       ├── search-vwgh-vwslg-544-a.json
│   │       ├── search-vwgh-vwslg-6843-a.json
│   │       ├── search-vwgh-vwslg-fallback-10414-1981.json
│   │       ├── search-vwgh-vwslg-fallback-1485-1950.json
│   │       ├── search-vwgh-vwslg-fallback-17-1947.json
│   │       ├── search-vwgh-vwslg-fallback-18000-2020.json
│   │       ├── search-vwgh-vwslg-fallback-1809-1950.json
│   │       ├── search-vwgh-vwslg-fallback-296-1948.json
│   │       ├── search-vwgh-vwslg-fallback-544-1952.json
│   │       ├── search-vwgh-vwslg-fallback-64-1947.json
│   │       ├── search-vwgh-vwslg-fallback-8000-1980.json
│   │       ├── search-vwgh-vwslg-fallback-9766-1979.json
│   │       ├── search-vwgh-vwslg-fallback-99999-2010.json
│   │       └── search-zero-hits.json
│   ├── resources/
│   │   └── ris-document.resource.test.ts
│   ├── scripts/
│   │   └── clean-mcpb.test.ts
│   ├── services/
│   │   └── ris/
│   │       ├── case-number.test.ts
│   │       ├── closing-marks.test.ts
│   │       ├── compose-text.test.ts
│   │       ├── document-link.test.ts
│   │       ├── law-title.test.ts
│   │       ├── normalizer.test.ts
│   │       ├── reference-examples.test.ts
│   │       ├── request-builder.test.ts
│   │       ├── ris-service.test.ts
│   │       ├── spelled-gazette.test.ts
│   │       └── sub-provisions.test.ts
│   └── tools/
│       ├── _dropped-filters.test.ts
│       ├── _shared-input-folds.test.ts
│       ├── _shared.test.ts
│       ├── _wire.ts
│       ├── document-markdown.test.ts
│       ├── framework-contract.test.ts
│       ├── issuer-and-recency-filters.test.ts
│       ├── paging.test.ts
│       ├── ris-get-document.tool.test.ts
│       ├── ris-http-errors.test.ts
│       ├── ris-list-reference.tool.test.ts
│       ├── ris-lookup-citation.tool.test.ts
│       ├── ris-record-metadata.test.ts
│       ├── ris-search-announcements.tool.test.ts
│       ├── ris-search-case-law.tool.test.ts
│       ├── ris-search-drafts.tool.test.ts
│       ├── ris-search-gazette.tool.test.ts
│       ├── ris-search-legislation.tool.test.ts
│       └── ris-track-changes.tool.test.ts
├── .dockerignore
├── .env.example
├── .gitattributes
├── .gitignore
├── .mcpbignore
├── AGENTS.md
├── biome.json
├── bun.lock
├── bunfig.toml
├── CHANGELOG.md
├── CITATION.cff
├── CLAUDE.md
├── devcheck.config.json
├── Dockerfile
├── LICENSE
├── manifest.json
├── mcp.json
├── package.json
├── plugin.json
├── README.md
├── server.json
├── tsconfig.build.json
├── tsconfig.json
├── tsconfig.scripts.json
└── vitest.config.ts
```

_Note: This tree excludes files and directories matched by .gitignore and default patterns._
