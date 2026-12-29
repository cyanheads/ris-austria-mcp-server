/**
 * @fileoverview Tests for the ris_list_reference tool — every topic returns non-empty,
 * well-shaped data, and format() carries the same data as the structured result.
 * @module tests/tools/ris-list-reference.tool.test
 */

import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { describe, expect, it } from 'vitest';
import { risListReference } from '@/mcp-server/tools/definitions/ris-list-reference.tool.js';
import {
  type IssuingBody,
  RIS_ISSUING_BODIES,
  RIS_MINISTRIES,
} from '@/services/ris/reference/index.js';

import { contentText, expectArgumentRejection, HOSTILE_TEXT, readCommonMark } from './_wire.js';

const TOPICS = [
  'applications',
  'courts',
  'states',
  'decision_types',
  'decision_kinds',
  'issuing_bodies',
  'ministries',
  'collections',
  'stages',
  'changed_since_intervals',
  'section_types',
  'gazette_parts',
  'law_types',
  'district_authorities',
  'justiz_subject_areas',
  'search_syntax',
  'citation_formats',
] as const;

async function run(topic: (typeof TOPICS)[number]) {
  const ctx = createMockContext();
  const input = risListReference.input.parse({ topic });
  return await risListReference.handler(input, ctx);
}

type ReferenceResult = Awaited<ReturnType<typeof run>>;

/** The text of the single block format() renders for `result`. */
function formatText(result: ReferenceResult): string {
  const blocks = risListReference.format!(result);
  expect(blocks).toHaveLength(1);
  return (blocks[0] as { type: 'text'; text: string }).text;
}

/**
 * What a CommonMark parse of a topic's content[] reads ({@link readCommonMark}): one heading
 * naming the topic, the summary, a table with a `Value | Label | <detail key>…` header row and
 * one row per entry — an absent detail an empty cell, a line break in a cell a space, since a
 * table row ends at one — then the notes as a bullet list. Every string reads back as written.
 */
function expectedReading(result: ReferenceResult): string {
  const keys = [...new Set(result.entries.flatMap((e) => e.details.map((d) => d.key)))];
  const row = (tag: 'td' | 'th', cells: readonly string[]) => [
    '⟨tr_open⟩',
    ...cells.flatMap((c) => [`⟨${tag}_open⟩`, c.replace(/\r\n?|\n/gu, ' '), `⟨${tag}_close⟩`]),
    '⟨tr_close⟩',
  ];
  return [
    '⟨heading_open⟩',
    `ris_list_reference — ${result.topic}`,
    '⟨heading_close⟩',
    result.summary,
    '⟨table_open⟩',
    '⟨thead_open⟩',
    ...row('th', ['Value', 'Label', ...keys]),
    '⟨thead_close⟩',
    '⟨tbody_open⟩',
    ...result.entries.flatMap((e) =>
      row('td', [
        e.value,
        e.label,
        ...keys.map((k) => e.details.find((d) => d.key === k)?.value ?? ''),
      ]),
    ),
    '⟨tbody_close⟩',
    '⟨table_close⟩',
    ...(result.notes.length === 0
      ? []
      : [
          '⟨strong⟩Notes:⟨/strong⟩',
          '⟨bullet_list_open⟩',
          ...result.notes.flatMap((n) => ['⟨list_item_open⟩', n, '⟨list_item_close⟩']),
          '⟨bullet_list_close⟩',
        ]),
  ].join('\n\n');
}

describe('risListReference', () => {
  for (const topic of TOPICS) {
    it(`returns non-empty, schema-conformant data for topic "${topic}"`, async () => {
      const result = await run(topic);
      expect(result).toEqual(expect.schemaMatching(risListReference.output));
      expect(result.topic).toBe(topic);
      expect(result.summary.length).toBeGreaterThan(20);
      expect(result.entries.length).toBeGreaterThan(0);
      for (const entry of result.entries) {
        expect(entry.value.length).toBeGreaterThan(0);
        expect(entry.label.length).toBeGreaterThan(0);
      }
    });

    // The static tables carry Markdown-active text (`SucheIn<Land>`, `"<ABBR> Gesamtvertrag"`,
    // a backticked `Bundesgesetzblatt`), which content[] must read back as written (#94).
    it(`content[] reads back every string of topic "${topic}"`, async () => {
      const result = await runToolContract(risListReference, { topic });
      expect(result.isError).not.toBe(true);
      const structured = await run(topic);
      expect(result.structuredContent).toEqual(structured);
      expect(result.content).toHaveLength(1);
      expect(readCommonMark(contentText(result))).toBe(expectedReading(structured));
    });
  }

  it('rejects an unknown topic at schema level', () => {
    expect(() => risListReference.input.parse({ topic: 'nonexistent' })).toThrow();
  });

  it('covers all 39 applications with binding status and History aliases', async () => {
    const result = await run('applications');
    expect(result.entries).toHaveLength(39);
    const brkons = result.entries.find((e) => e.value === 'BrKons');
    expect(brkons?.details).toContainEqual({ key: 'History feed name', value: 'Bundesnormen' });
    const bgblalt = result.entries.find((e) => e.value === 'BgblAlt');
    expect(bgblalt?.details).toContainEqual({ key: 'Formats', value: 'none' });
    for (const entry of result.entries) {
      expect(entry.details.some((d) => d.key === 'Binding')).toBe(true);
    }
  });

  it('covers all 17 courts with successor mapping and GZ examples', async () => {
    const result = await run('courts');
    expect(result.entries).toHaveLength(17);
    const uvs = result.entries.find((e) => e.value === 'uvs');
    expect(uvs?.details).toContainEqual({ key: 'Successor', value: 'lvwg' });
    const withGz = result.entries.filter((e) =>
      e.details.some((d) => d.key === 'Geschäftszahl example'),
    );
    expect(withGz).toHaveLength(16); // all except normenliste (a norm index, not decisions)
  });

  it('carries all three Bundesland spellings per state', async () => {
    const result = await run('states');
    expect(result.entries).toHaveLength(9);
    const kaernten = result.entries.find((e) => e.value === 'kaernten');
    expect(kaernten?.details).toContainEqual({
      key: 'Flat enum (most applications)',
      value: 'Kaernten',
    });
    expect(kaernten?.details).toContainEqual({
      key: 'Flat enum (Bvb districts)',
      value: 'Kärnten',
    });
  });

  it('lists the 12 Dsk decision kinds', async () => {
    const result = await run('decision_kinds');
    const dsk = result.entries.find((e) => e.value === 'dsk');
    const values = dsk?.details.find((d) => d.key === 'Values')?.value ?? '';
    expect(values.split(' | ')).toHaveLength(12);
    expect(values).toContain('BescheidBeschwerde');
  });

  it('carries exact composite issuer values for social insurance', async () => {
    const result = await run('issuing_bodies');
    expect(result.entries.length).toBeGreaterThanOrEqual(120);
    const oegk = result.entries.find((e) => e.value === 'Österreichische Gesundheitskasse (ÖGK)');
    expect(oegk?.label).toBe('Avsv Urheber');
  });

  it('shows the accepted abbreviation on every suffixed Avsv row, and says it is accepted (#38)', async () => {
    const result = await run('issuing_bodies');
    const bodies: readonly IssuingBody[] = RIS_ISSUING_BODIES;
    const carrying = bodies.filter((body) => body.abbreviation !== undefined);
    expect(carrying).toHaveLength(28);
    for (const body of carrying) {
      const entry = result.entries.find((e) => e.value === body.value);
      expect(entry?.details, body.value).toContainEqual({
        key: 'Accepted abbreviation',
        value: body.abbreviation,
      });
    }
    const withDetail = result.entries.filter((e) =>
      e.details.some((d) => d.key === 'Accepted abbreviation'),
    );
    expect(withDetail).toHaveLength(28);
    const notes = result.notes.join(' ');
    expect(notes).toContain('abbreviation');
    expect(notes).not.toContain('pass them completely');
    expect(notes).not.toContain('78 notices');
    const text = (risListReference.format!(result)[0] as { type: 'text'; text: string }).text;
    expect(text).toContain('| Österreichische Gesundheitskasse (ÖGK) | Avsv Urheber |');
    expect(text).toContain('Accepted abbreviation');
  });

  it('lists the ministries in office since 2025 (#44)', async () => {
    const result = await run('ministries');
    for (const [abbreviation, composite] of [
      ['BMWET', 'BMWET (Bundesministerium für Wirtschaft, Energie und Tourismus)'],
      ['BMIMI', 'BMIMI (Bundesministerium für Innovation, Mobilität und Infrastruktur)'],
      ['BMEIF', 'BMEIF (Bundesministerium für Europa, Integration und Familie)'],
      ['BMFI', 'BMFI (Bundesministerin für Frauen und Integration)'],
    ] as const) {
      const entry = result.entries.find(
        (e) => e.value === abbreviation && e.details.some((d) => d.value === composite),
      );
      expect(entry, composite).toBeDefined();
    }
    expect(result.entries).toHaveLength(RIS_MINISTRIES.length);
    expect(result.notes.join(' ')).toContain('passed to RIS unchanged');
  });

  it('lists changed_since only under the five collections RIS honors it on (#37)', async () => {
    const result = await run('collections');
    const withRecency = result.entries
      .filter((e) =>
        (e.details.find((d) => d.key === 'Supported parameters')?.value ?? '')
          .split(', ')
          .includes('changed_since'),
      )
      .map((e) => e.value);
    expect(withRecency.sort()).toEqual([
      'council_minutes',
      'court_rules',
      'health_structure_plans',
      'ministerial_decrees',
      'trade_exam_rules',
    ]);
    const notes = result.notes.join(' ');
    expect(notes).not.toMatch(/changed_since[^.]*every collection/u);
    expect(notes).toContain('ris_track_changes');
  });

  it('states the lookup ranking and the partless-BGBl ambiguity in citation_formats', async () => {
    const result = await run('citation_formats');
    const via = (kind: string) =>
      result.entries
        .find((entry) => entry.value === kind)
        ?.details.find((detail) => detail.key === 'Resolves via')?.value ?? '';
    const desc = (kind: string) =>
      result.entries.find((entry) => entry.value === kind)?.label ?? '';
    expect(via('norm')).toContain('("EStG" → EStG 1988)');
    expect(via('gazette')).toContain('returns found: false naming each part');
    expect(via('norm')).toContain('searched once more spelled out ("PrivatstiftungsG"');
    expect(via('case_number')).toContain(
      'only a document that carries the cited number counts: the decision text, then',
    );
    // Optional trailing ")" is claimed only for Abs/Z/Nr/TP, lit/sublit/Buchst., and Abschnitt/Abschn.,
    // never for ordinal or numbered sub-provision nouns like Satz, Fall, or UAbs.
    expect(desc('norm')).not.toMatch(/HS\/TS\/UAbs,\s*each accepting an optional trailing "\)"/);
    expect(desc('norm')).toContain('these families accept an optional trailing ")"');
  });

  it('states in gazette_parts that BgblAlt has no full text and how to narrow it (#122)', async () => {
    const result = await run('gazette_parts');
    const bgblalt = result.entries.find((e) => e.value === 'BgblAlt');
    const note = bgblalt?.details.find((d) => d.key === 'Note')?.value ?? '';
    expect(note).toContain('no full text');
    expect(note).toContain('title');
    expect(note).toContain('number');
    expect(note).toContain('published_from/published_to');
    const notes = result.notes.join(' ');
    expect(notes).toContain('BgblAlt');
    expect(notes).toContain('no full text');
    expect(notes).toContain('title');
    expect(notes).toContain('number');
    expect(notes).toContain('published_from/published_to');
    expect(notes).toContain('query');
    const text = readCommonMark(formatText(result));
    expect(text).toContain('no full text');
    expect(text).toContain('published_from/published_to');
  });

  it('makes no Kundmachung.Periode claim for changed_since (#37)', async () => {
    const result = await run('changed_since_intervals');
    expect(result.notes.join(' ')).not.toContain('Kundmachung.Periode');
  });

  it('maps ministry abbreviations to full designations', async () => {
    const result = await run('ministries');
    const bmf = result.entries.find(
      (e) => e.value === 'BMF' && e.label === 'Bundesministerium für Finanzen',
    );
    expect(bmf).toBeDefined();
    expect(bmf?.details).toContainEqual({
      key: 'Mrp exact value',
      value: 'BMF (Bundesministerium für Finanzen)',
    });
  });

  it('lists every district authority with its state', async () => {
    const result = await run('district_authorities');
    expect(result.entries.length).toBeGreaterThanOrEqual(70);
    const liezen = result.entries.find((e) => e.value === 'Bezirkshauptmannschaft Liezen');
    expect(liezen?.label).toBe('District commission — Steiermark');
  });

  it('lists the 39 Fachgebiet values in the spelling RIS tags, and where the tags sit (#116)', async () => {
    const result = await run('justiz_subject_areas');
    expect(result.entries).toHaveLength(39);
    const values = result.entries.map((entry) => entry.value);
    expect(values).toContain('Standes- und Disziplinarrecht der Anwälte');
    expect(values).not.toContain('Standes- und Disziplinarrecht für Anwälte');
    const notes = result.notes.join(' ');
    expect(notes).not.toMatch(/0 hits|no tagged documents|2026-07-05/u);
    expect(notes).toContain(
      'RIS tags decision texts only — from 2022, mostly from 2023 on, and not all of them — and no headnotes',
    );
    expect(notes).toContain('subject_areas');
  });

  it('says where the justiz decision_kind tags sit, never that they are unpopulated (#116)', async () => {
    const result = await run('decision_kinds');
    const justiz = result.entries.find((entry) => entry.value === 'justiz');
    const note = justiz?.details.find((detail) => detail.key === 'Note')?.value ?? '';
    expect(note).not.toMatch(/not yet populated|0 hits|2026-07-05/u);
    expect(note).toContain('RIS tags decision texts only');
    expect(note).toContain('query or norm');
  });

  it('covers the seven announcement collections with their parameter sets', async () => {
    const result = await run('collections');
    expect(result.entries).toHaveLength(7);
    const decrees = result.entries.find((e) => e.value === 'ministerial_decrees');
    const params = decrees?.details.find((d) => d.key === 'Supported parameters')?.value ?? '';
    expect(params).toContain('norm');
    expect(params).not.toContain('published_from');
  });

  it('renders a markdown table with dynamic detail columns', async () => {
    const result = await run('changed_since_intervals');
    expect(result.entries).toHaveLength(6);
    const text = (risListReference.format!(result)[0] as { type: 'text'; text: string }).text;
    expect(text).toContain('| Value | Label | RIS value |');
    expect(text).toContain('| one_week | Within the last week | EinerWoche |');
  });

  // A renderer consumes a backslash standing before ASCII punctuation and splits a row at an
  // unescaped pipe, so either in a cell value would drop or shift text (#41).
  it('reads back backslashes and pipes in cells verbatim', () => {
    const result = {
      topic: 'search_syntax',
      summary: 'Escaping fixture — values carrying backslashes and pipes.',
      entries: [
        {
          value: String.raw`x\|y`,
          label: String.raw`a\*b|c`,
          details: [{ key: 'Example', value: String.raw`C:\dir|tail` }],
        },
      ],
      notes: [],
    };

    expect(readCommonMark(formatText(result))).toBe(expectedReading(result));
  });

  it.each(Object.entries(HOSTILE_TEXT))(
    'reads back %s text in the summary, a note, and every kind of cell',
    (_shape, text) => {
      const result = {
        topic: 'search_syntax',
        summary: text,
        entries: [
          { value: text, label: text, details: [{ key: text, value: text }] },
          { value: 'plain', label: 'no detail', details: [] },
        ],
        notes: [text, 'A second note.'],
      };

      expect(readCommonMark(formatText(result))).toBe(expectedReading(result));
    },
  );

  // A table row ends at any line ending — LF, CRLF, or a lone CR.
  it('reads a CRLF or a lone CR in a cell as a space', () => {
    const result = {
      topic: 'search_syntax',
      summary: 'Line-ending fixture.',
      entries: [{ value: 'a\r\nb', label: 'c\rd', details: [{ key: 'e\r\nf', value: 'g\rh\ni' }] }],
      notes: [],
    };

    const reading = readCommonMark(formatText(result));
    expect(reading).toBe(expectedReading(result));
    expect(reading).toContain('⟨td_open⟩\n\ng h i\n\n⟨td_close⟩');
  });
});

describe('risListReference — value selects entries (#143)', () => {
  async function select(topic: (typeof TOPICS)[number], value?: string) {
    const result = await runToolContract(risListReference, {
      topic,
      ...(value !== undefined && { value }),
    });
    expect(result.isError).not.toBe(true);
    const structured = result.structuredContent as ReferenceResult & { notice?: string };
    return { result, structured, values: structured.entries.map((entry) => entry.value) };
  }

  it.each([
    ['applications', 'BrKons', ['BrKons']],
    ['applications', 'brkons', ['BrKons']],
    ['applications', ' BrKons ', ['BrKons']],
    ['applications', 'Bundesnormen', ['BrKons']],
    ['ministries', 'Bundesministerium für Justiz', ['BMJ']],
    ['ministries', 'BUNDESMINISTERIUM FÜR JUSTIZ', ['BMJ']],
    ['ministries', 'BMEIA', ['BMEIA', 'BMEIA']],
    ['issuing_bodies', 'ÖGK', ['Österreichische Gesundheitskasse (ÖGK)']],
    ['states', 'Kärnten', ['kaernten']],
  ] as const)(
    '%s "%s" matches on a whole value, label, or detail',
    async (topic, value, expected) => {
      expect((await select(topic, value)).values).toEqual(expected);
    },
  );

  // A cell joining several values for display holds each of them.
  it.each([
    ['decision_kinds', 'Beschluss', ['vfgh', 'vwgh', 'bvwg', 'lvwg', 'uvs', 'asylgh', 'verg']],
    ['search_syntax', 'AND', ['UND / AND']],
    ['search_syntax', 'und', ['UND / AND']],
    ['collections', 'session_number', ['council_minutes']],
    ['stages', 'decided_to', ['government_bills']],
    ['citation_formats', 'RS0022961', ['case_number']],
  ] as const)('%s "%s" matches one member of a listed cell', async (topic, value, expected) => {
    expect((await select(topic, value)).values).toEqual(expected);
  });

  it('matches every ministry a parameter accepts', async () => {
    const { values } = await select('ministries', 'mrp_einbringer');
    const accepted = RIS_MINISTRIES.filter(({ acceptedBy }) =>
      (acceptedBy as readonly string[]).includes('mrp_einbringer'),
    );
    expect(values).toHaveLength(accepted.length);
    expect(values.length).toBeGreaterThan(1);
  });

  it.each([
    ['decision_kinds', 'Beschluss | Erkenntnis | Vergleich'],
    ['decision_kinds', 'Beschl'],
    ['applications', 'Consolidated'],
  ] as const)('%s "%s" is no substring or partial-list match', async (topic, value) => {
    expect((await select(topic, value)).values).toEqual([]);
  });

  it('returns a selected entry whole, with the topic’s summary and notes and no notice', async () => {
    const whole = await run('applications');
    const { result, structured } = await select('applications', 'BrKons');
    expect(structured).toEqual({
      topic: 'applications',
      summary: whole.summary,
      entries: whole.entries.filter((entry) => entry.value === 'BrKons'),
      notes: whole.notes,
    });
    expect(readCommonMark(contentText(result))).toBe(expectedReading(structured));
  });

  it('answers an unknown value with no entries and a notice on both surfaces', async () => {
    const whole = await run('courts');
    const { result, structured } = await select('courts', '*zzz* <b>_1_</b>');
    const notice =
      'No courts entry has "*zzz* <b>_1_</b>" as its value, label, or a detail. Omit value to read the whole table.';
    expect(structured).toEqual({
      topic: 'courts',
      summary: whole.summary,
      entries: [],
      notes: whole.notes,
      notice,
    });
    const text = contentText(result);
    expect(text).not.toContain('| Value | Label |');
    const read = readCommonMark(text);
    expect(read).toContain('No matching entries.');
    expect(read).toContain(`⟨blockquote_open⟩\n\n${notice}\n\n⟨blockquote_close⟩`);
    for (const note of whole.notes) expect(read).toContain(note);
  });

  it.each(TOPICS)(
    'topic %s without value returns the whole table and nothing else',
    async (topic) => {
      const { result, structured } = await select(topic);
      expect(Object.keys(structured).toSorted()).toEqual(['entries', 'notes', 'summary', 'topic']);
      for (const entry of (await run(topic)).entries) {
        expect(Object.keys(entry).toSorted()).toEqual(['details', 'label', 'value']);
      }
      expect(readCommonMark(contentText(result))).toBe(expectedReading(structured));
    },
  );

  it('reads value: "" as omitted over runToolContract, returning the whole table on both surfaces (#138)', async () => {
    const omitted = await select('applications');
    const blank = await select('applications', '');
    expect(blank.structured).toEqual(omitted.structured);
    expect(blank.structured.notice).toBeUndefined();
    expect(contentText(blank.result)).toBe(contentText(omitted.result));
  });

  it.each(['   ', '\t\n', '\u00A0\u3000'])(
    'rejects whitespace-only value %j over runToolContract',
    async (ws) => {
      const result = await runToolContract(risListReference, { topic: 'applications', value: ws });
      expectArgumentRejection(result, ['value: ', 'omit the field to leave it unfiltered']);
    },
  );

  it('keeps required topic: "" rejected with -32602', async () => {
    const result = await runToolContract(risListReference, { topic: '' as never });
    expectArgumentRejection(result, ['topic: Invalid option']);
  });
});
