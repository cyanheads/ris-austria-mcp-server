/**
 * @fileoverview The switch, log line, and counter every pre-validation fold in `_shared.ts`
 * carries (#107). A fold that changes a value writes one log line and adds one to
 * `ris.input.folded`, keyed by the tool or resource and the field; a value already its code does
 * neither; `RIS_FOLD_INPUT_SPELLINGS=false` restores strict validation for every fold, the #58
 * state-name fold included. `createCounter` is wrapped so the suite reads what each fold
 * records while the framework's instrument still receives it. Fully offline: input schemas and
 * one framework argument parse with the handler replaced, no service.
 * @module tests/tools/_shared-input-folds.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { logger } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';

import { risDocumentResource } from '@/mcp-server/resources/definitions/ris-document.resource.js';
import { risGetDocument } from '@/mcp-server/tools/definitions/ris-get-document.tool.js';
import { risLookupCitation } from '@/mcp-server/tools/definitions/ris-lookup-citation.tool.js';
import { risSearchAnnouncements } from '@/mcp-server/tools/definitions/ris-search-announcements.tool.js';
import { risSearchCaseLaw } from '@/mcp-server/tools/definitions/ris-search-case-law.tool.js';
import { risSearchGazette } from '@/mcp-server/tools/definitions/ris-search-gazette.tool.js';
import { risSearchLegislation } from '@/mcp-server/tools/definitions/ris-search-legislation.tool.js';
import { risTrackChanges } from '@/mcp-server/tools/definitions/ris-track-changes.tool.js';

import { expectArgumentRejection } from './_wire.js';

/** Every value a counter created through `@cyanheads/mcp-ts-core/utils` recorded, in order. */
const { recorded } = vi.hoisted(() => ({
  recorded: [] as { attributes: unknown; name: string; value: number }[],
}));

vi.mock('@cyanheads/mcp-ts-core/utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cyanheads/mcp-ts-core/utils')>();
  return {
    ...actual,
    createCounter: (...args: Parameters<typeof actual.createCounter>) => {
      const counter = actual.createCounter(...args);
      return {
        add: (...record: Parameters<typeof counter.add>) => {
          recorded.push({ name: args[0], value: record[0], attributes: record[1] });
          counter.add(...record);
        },
      };
    },
  };
});

let info: MockInstance<typeof logger.info>;

beforeEach(() => {
  recorded.length = 0;
  info = vi.spyOn(logger, 'info');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.resetModules();
});

/** The one count a fold at `definition`/`field` records. */
function countAt(definition: string, field: string) {
  return {
    name: 'ris.input.folded',
    value: 1,
    attributes: { 'ris.input.definition': definition, 'ris.input.field': field },
  };
}

/** The one log line a fold at `definition`/`field` writes, folding the value to `folded`. */
function expectFoldLog(definition: string, field: string, folded: string): void {
  expect(info).toHaveBeenCalledTimes(1);
  expect(info).toHaveBeenCalledWith(
    `Folded ${definition} ${field} to "${folded}" before validation.`,
    expect.objectContaining({
      operation: 'FoldInputSpelling',
      extra: expect.objectContaining({ definition, field, folded }),
    }),
  );
}

describe('a fold that changes a value logs once and counts once, by definition and field', () => {
  it.each<[string, string, { readonly input: { parse: (v: unknown) => unknown } }, object, string]>(
    [
      ['ris_search_case_law', 'court', risSearchCaseLaw, { court: 'Vfgh', query: 'x' }, 'vfgh'],
      [
        'ris_lookup_citation',
        'court',
        risLookupCitation,
        { citation: 'G 1/26', court: 'VWGH' },
        'vwgh',
      ],
      [
        'ris_get_document',
        'application',
        risGetDocument,
        { application: 'vfgh', document_number: 'JFT_1' },
        'Vfgh',
      ],
      ['ris_track_changes', 'application', risTrackChanges, { application: ' brkons ' }, 'BrKons'],
      [
        'ris_document',
        'application',
        { input: risDocumentResource.params as { parse: (v: unknown) => unknown } },
        { application: 'lrkons', documentNumber: 'NOR1' },
        'LrKons',
      ],
      [
        'ris_search_case_law',
        'state',
        risSearchCaseLaw,
        { court: 'lvwg', state: 'Tirol' },
        'tirol',
      ],
      [
        'ris_lookup_citation',
        'state',
        risLookupCitation,
        { citation: '§ 1 DSG', state: 'Vienna' },
        'wien',
      ],
      ['ris_search_legislation', 'scope', risSearchLegislation, { scope: 'Kärnten' }, 'kaernten'],
      ['ris_search_gazette', 'scope', risSearchGazette, { scope: 'FEDERAL' }, 'federal'],
      [
        'ris_search_announcements',
        'plan_state',
        risSearchAnnouncements,
        { collection: 'health_structure_plans', plan_state: 'Styria' },
        'steiermark',
      ],
    ],
  )('%s %s', (definition, field, schema, input, folded) => {
    schema.input.parse(input);
    expectFoldLog(definition, field, folded);
    expect(recorded).toEqual([countAt(definition, field)]);
  });

  it.each<[{ readonly input: { parse: (v: unknown) => unknown } }, object]>([
    [risSearchCaseLaw, { court: 'vfgh', query: 'x' }],
    [risGetDocument, { application: 'Vfgh', document_number: 'JFT_1' }],
    [risSearchCaseLaw, { court: 'lvwg', state: 'tirol' }],
    [risSearchLegislation, {}],
  ])(
    'a value already its code, or an omitted field, neither logs nor counts: %#',
    (schema, input) => {
      schema.input.parse(input);
      expect(info).not.toHaveBeenCalled();
      expect(recorded).toEqual([]);
    },
  );

  it('a value the fold cannot place neither logs nor counts, and is rejected', () => {
    expect(risSearchCaseLaw.input.safeParse({ court: 'OGH', query: 'x' }).success).toBe(false);
    expect(info).not.toHaveBeenCalled();
    expect(recorded).toEqual([]);
  });

  it('a tool call through the framework argument parse logs once and counts once', async () => {
    const received: unknown[] = [];
    const result = await runToolContract(
      {
        ...risTrackChanges,
        handler: (input, ctx) => {
          received.push(input.application);
          ctx.enrich({ application: input.application, page: 1, pageSize: 20, totalCount: 0 });
          return { results: [] };
        },
      },
      { application: 'VFGH' } as never,
    );
    expect(result.isError).not.toBe(true);
    expect(received).toEqual(['Vfgh']);
    expectFoldLog('ris_track_changes', 'application', 'Vfgh');
    expect(recorded).toEqual([countAt('ris_track_changes', 'application')]);
  });
});

describe('RIS_FOLD_INPUT_SPELLINGS=false — strict validation for every fold', () => {
  /** The tool and resource definitions, imported fresh so they read the stubbed environment. */
  async function importDefinitions(value: string) {
    vi.stubEnv('RIS_FOLD_INPUT_SPELLINGS', value);
    vi.resetModules();
    const utils = await import('@cyanheads/mcp-ts-core/utils');
    info = vi.spyOn(utils.logger, 'info');
    return {
      announcements: (
        await import('@/mcp-server/tools/definitions/ris-search-announcements.tool.js')
      ).risSearchAnnouncements,
      caseLaw: (await import('@/mcp-server/tools/definitions/ris-search-case-law.tool.js'))
        .risSearchCaseLaw,
      gazette: (await import('@/mcp-server/tools/definitions/ris-search-gazette.tool.js'))
        .risSearchGazette,
      getDocument: (await import('@/mcp-server/tools/definitions/ris-get-document.tool.js'))
        .risGetDocument,
      legislation: (await import('@/mcp-server/tools/definitions/ris-search-legislation.tool.js'))
        .risSearchLegislation,
      listReference: (await import('@/mcp-server/tools/definitions/ris-list-reference.tool.js'))
        .risListReference,
      lookupCitation: (await import('@/mcp-server/tools/definitions/ris-lookup-citation.tool.js'))
        .risLookupCitation,
      resource: (await import('@/mcp-server/resources/definitions/ris-document.resource.js'))
        .risDocumentResource,
      trackChanges: (await import('@/mcp-server/tools/definitions/ris-track-changes.tool.js'))
        .risTrackChanges,
    };
  }

  it.each([
    ['court "Vfgh"', 'caseLaw', { court: 'Vfgh', query: 'x' }, 'court: Invalid option'],
    ['state "Tirol"', 'caseLaw', { court: 'lvwg', state: 'Tirol' }, 'state: Invalid option'],
    ['scope "FEDERAL"', 'legislation', { scope: 'FEDERAL' }, 'scope: Invalid option'],
    ['scope "FEDERAL"', 'gazette', { scope: 'FEDERAL' }, 'scope: Invalid option'],
    ['state "Tirol"', 'gazette', { scope: 'district', state: 'Tirol' }, 'state: Invalid option'],
    [
      'plan_state "Styria"',
      'announcements',
      { collection: 'health_structure_plans', plan_state: 'Styria' },
      'plan_state: Invalid option',
    ],
    [
      'court "VWGH"',
      'lookupCitation',
      { citation: 'G 1/26', court: 'VWGH' },
      'court: Invalid option',
    ],
    [
      'state "Vienna"',
      'lookupCitation',
      { citation: '§ 1 DSG', state: 'Vienna' },
      'state: Invalid option',
    ],
    [
      'application "vfgh"',
      'getDocument',
      { application: 'vfgh', document_number: 'JFT_1' },
      'application: Invalid option',
    ],
    ['application "vfgh"', 'trackChanges', { application: 'vfgh' }, 'application: Invalid option'],
  ] as const)('rejects %s on %s as an unfolded enum does', async (_label, tool, input, phrase) => {
    const definitions = await importDefinitions('false');
    const result = await runToolContract(definitions[tool] as never, input as never);
    expectArgumentRejection(result, [phrase]);
    expect(info).not.toHaveBeenCalled();
    expect(recorded).toEqual([]);
  });

  it('still reads "" on optional inputs (including all 8 z.preprocess fields) as omitted while keeping required enums rejected (#138)', async () => {
    const definitions = await importDefinitions('false');
    const okOutput = z.object({ ok: z.boolean() });
    const capture = async (def: object, args: Record<string, unknown>) => {
      let parsed: Record<string, unknown> | undefined;
      const result = await runToolContract(
        {
          ...def,
          enrichment: undefined,
          format: () => [{ type: 'text' as const, text: 'ok' }],
          handler: (input: Record<string, unknown>) => {
            parsed = input;
            return { ok: true };
          },
          output: okOutput,
        } as never,
        args as never,
      );
      return { parsed, result };
    };
    const optionalCases = [
      ['legislation', 'scope', {}, 'federal'],
      ['legislation', 'query', {}, undefined],
      ['legislation', 'gazette_number', {}, undefined],
      ['gazette', 'scope', {}, 'federal'],
      ['gazette', 'state', { scope: 'district' }, undefined],
      ['caseLaw', 'state', { court: 'lvwg' }, undefined],
      ['announcements', 'plan_state', { collection: 'health_structure_plans' }, undefined],
      ['lookupCitation', 'state', { citation: '§ 1 DSG' }, undefined],
      ['lookupCitation', 'court', { citation: 'G 1/26' }, undefined],
      ['getDocument', 'application', {}, undefined],
      ['listReference', 'value', { topic: 'applications' }, undefined],
    ] as const;

    for (const [toolKey, field, baseArgs, expectedValue] of optionalCases) {
      const def = definitions[toolKey];
      const omitted = await capture(def, { ...baseArgs });
      const blank = await capture(def, { ...baseArgs, [field]: '' });
      expect(blank.result.isError, `${toolKey}.${field}`).not.toBe(true);
      expect(blank.parsed, `${toolKey}.${field}`).toStrictEqual(omitted.parsed);
      expect(blank.parsed?.[field], `${toolKey}.${field}`).toBe(expectedValue);
    }

    const reqCourt = await runToolContract(definitions.caseLaw, { court: '' as never });
    expectArgumentRejection(reqCourt, ['court: Invalid option']);
    const reqApp = await runToolContract(definitions.trackChanges, { application: '' as never });
    expectArgumentRejection(reqApp, ['application: Invalid option']);
    expect(info).not.toHaveBeenCalled();
    expect(recorded).toEqual([]);
  });

  it('rejects application "vfgh" on the ris://document resource', async () => {
    const { resource } = await importDefinitions('false');
    const params = resource.params as { safeParse: (v: unknown) => { success: boolean } };
    expect(params.safeParse({ application: 'vfgh', documentNumber: 'NOR1' }).success).toBe(false);
    expect(recorded).toEqual([]);
  });

  it('folds as the default does when set to true', async () => {
    const { caseLaw } = await importDefinitions('true');
    expect(caseLaw.input.parse({ court: 'Vfgh', query: 'x' }).court).toBe('vfgh');
    expect(recorded).toEqual([countAt('ris_search_case_law', 'court')]);
  });
});

describe('case-number labels (#163)', () => {
  afterEach(() => vi.doUnmock('@/services/ris/ris-service.js'));
  it.each(['true', 'false'])('respects RIS_FOLD_INPUT_SPELLINGS=%s', async (value) => {
    vi.stubEnv('RIS_FOLD_INPUT_SPELLINGS', value);
    vi.resetModules();
    const searchCaseLaw = vi.fn().mockResolvedValue({ hits: [], page: 1, pageSize: 20, total: 0 });
    vi.doMock('@/services/ris/ris-service.js', () => ({
      getRisService: () => ({ searchCaseLaw }),
    }));
    const utils = await import('@cyanheads/mcp-ts-core/utils');
    info = vi.spyOn(utils.logger, 'info');
    const { risSearchCaseLaw: search } = await import(
      '@/mcp-server/tools/definitions/ris-search-case-law.tool.js'
    );
    const result = await runToolContract(search, { court: 'dok', case_number: 'GZ 77/8-DOK/09' });
    expect(result.isError).not.toBe(true);
    const enabled = value === 'true';
    expect(searchCaseLaw.mock.calls[0]?.[0].caseNumber).toBe(
      enabled ? '77/8-DOK/09' : 'GZ 77/8-DOK/09',
    );
    expect(recorded).toEqual(enabled ? [countAt('ris_search_case_law', 'case_number')] : []);
    expect(info).toHaveBeenCalledTimes(enabled ? 1 : 0);
  });
});

describe('section-prefix folding in ris_search_legislation (#125)', () => {
  async function loadLegislationWithMockService(foldEnv?: string) {
    if (foldEnv !== undefined) vi.stubEnv('RIS_FOLD_INPUT_SPELLINGS', foldEnv);
    vi.resetModules();
    const searchLegislation = vi.fn().mockResolvedValue({
      hits: [],
      page: 1,
      pageSize: 20,
      total: 0,
    });
    vi.doMock('@/services/ris/ris-service.js', () => ({
      getRisService: () => ({ searchLegislation }),
    }));
    const utils = await import('@cyanheads/mcp-ts-core/utils');
    info = vi.spyOn(utils.logger, 'info');
    const { risSearchLegislation: legislation } = await import(
      '@/mcp-server/tools/definitions/ris-search-legislation.tool.js'
    );
    return { legislation, searchLegislation };
  }

  afterEach(() => {
    vi.doUnmock('@/services/ris/ris-service.js');
  });

  it('counts and logs once per folded section field without logging raw caller text', async () => {
    const { legislation, searchLegislation } = await loadLegislationWithMockService();
    const result = await runToolContract(legislation, {
      section_from: '§ 6',
      section_to: '§ 10',
      title: 'DSG',
    });
    expect(result.isError).not.toBe(true);
    expect(searchLegislation).toHaveBeenCalledTimes(1);
    expect(recorded).toEqual([
      countAt('ris_search_legislation', 'section_from'),
      countAt('ris_search_legislation', 'section_to'),
    ]);
    const foldLogs = info.mock.calls.filter(
      ([msg]) =>
        typeof msg === 'string' && msg.startsWith('Folded ris_search_legislation section_'),
    );
    expect(foldLogs).toHaveLength(2);
    expect(foldLogs[0]![0]).toContain('"6"');
    expect(foldLogs[0]![0]).not.toContain('§');
    expect(foldLogs[1]![0]).toContain('"10"');
    expect(foldLogs[1]![0]).not.toContain('§');
  });

  it('neither folds nor counts on scope_filter_mismatch or reversed force window', async () => {
    const { legislation, searchLegislation } = await loadLegislationWithMockService();
    const mismatch = await runToolContract(legislation, {
      language: 'english',
      section_from: '§ 6',
    });
    expect(mismatch.isError).toBe(true);

    const reversed = await runToolContract(legislation, {
      entered_force_from: '2026-06-30',
      entered_force_to: '2026-01-01',
      section_from: '§ 6',
    });
    expect(reversed.isError).not.toBe(true);
    expect(searchLegislation).not.toHaveBeenCalled();
    expect(recorded).toEqual([]);
  });

  it('leaves prefixed section values untouched with no notice, log, or count when RIS_FOLD_INPUT_SPELLINGS=false', async () => {
    const { legislation, searchLegislation } = await loadLegislationWithMockService('false');
    const result = await runToolContract(legislation, {
      section_from: '§ 6',
      section_to: 'Art. 10',
      title: 'DSG',
    });
    expect(result.isError).not.toBe(true);
    expect(searchLegislation.mock.calls[0]![0]).toMatchObject({
      sectionFrom: '§ 6',
      sectionTo: 'Art. 10',
    });
    expect(searchLegislation.mock.calls[0]![0]).not.toHaveProperty('sectionType');
    const notice = (result.structuredContent as Record<string, unknown>).notice as string;
    expect(notice).not.toContain('section_from');
    expect(notice).not.toContain('Stripped');
    expect(recorded).toEqual([]);
  });

  it('under RIS_FOLD_INPUT_SPELLINGS=false skips Art. III prefix stripping while converting bare Artikel Roman bounds (#183)', async () => {
    const { legislation, searchLegislation } = await loadLegislationWithMockService('false');
    const prefixed = await runToolContract(legislation, {
      section_from: 'Art. III',
      section_to: 'Art. III',
      title: 'EGVG',
    });
    expect(prefixed.isError).not.toBe(true);
    expect(searchLegislation.mock.calls[0]![0]).toMatchObject({
      sectionFrom: 'Art. III',
      sectionTo: 'Art. III',
    });
    expect(recorded).toEqual([]);

    const bare = await runToolContract(legislation, {
      section_from: 'XLII',
      section_to: 'XLII',
      section_type: 'Artikel',
      title: 'EGZPO',
    });
    expect(bare.isError).not.toBe(true);
    expect(searchLegislation.mock.calls[1]![0]).toMatchObject({
      sectionFrom: '42',
      sectionTo: '42',
      sectionType: 'Artikel',
    });
    expect((bare.structuredContent as Record<string, unknown>).notice).toContain('"42"');
    expect(recorded).toEqual([]);
  });
});
