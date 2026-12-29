/**
 * @fileoverview Unit and linear-time tests for spelled-out and screen-reader gazette normalization.
 * @module tests/services/ris/spelled-gazette
 */
import { describe, expect, it } from 'vitest';
import { normalizeSpelledGazettes } from '@/services/ris/spelled-gazette.js';

const CURRENT_YEAR = 2026;

function cpuMicros(fn: () => void): number {
  const start = process.threadCpuUsage();
  fn();
  const delta = process.threadCpuUsage(start);
  return delta.user + delta.system;
}

function expectLinearNormalization(build: (n: number) => string, from = 5_000): void {
  // Warm up
  normalizeSpelledGazettes(build(from), CURRENT_YEAR);
  const timings: number[] = [];
  for (let size = from; size <= from * 64; size *= 2) {
    const sample = build(size);
    const micros = Math.min(
      cpuMicros(() => normalizeSpelledGazettes(sample, CURRENT_YEAR)),
      cpuMicros(() => normalizeSpelledGazettes(sample, CURRENT_YEAR)),
    );
    expect(micros, `${size} chars`).toBeLessThan(250_000);
    timings.push(Math.max(micros, 1));
  }
  expect(timings.at(-1)! / timings[0]!).toBeLessThan(256);
}

describe('normalizeSpelledGazettes (#181)', () => {
  it.each<[string, string]>([
    ['Bundesgesetzblatt Teil eins, Nr. 165 aus 1999', 'BGBl. I Nr. 165/1999'],
    ['Bundesgesetzblatt Teil 2, Nr. 35 aus 1997', 'BGBl. II Nr. 35/1997'],
    ['Bundesgesetzblatt Teil 3, Nr. 62 aus 2013', 'BGBl. III Nr. 62/2013'],
    ['Bundesgesetzblatt Teil 1, Nr. 165 aus 1999', 'BGBl. I Nr. 165/1999'],
    ['Bundesgesetzblatt Teil zwei, Nr. 35 aus 1997', 'BGBl. II Nr. 35/1997'],
    ['Bundesgesetzblatt Teil drei, Nr. 62 aus 2013', 'BGBl. III Nr. 62/2013'],
    ['Bundesgesetzblatt Teil I, Nr. 165 aus 1999', 'BGBl. I Nr. 165/1999'],
    ['Bundesgesetzblatt Teil II, Nr. 35 aus 1997', 'BGBl. II Nr. 35/1997'],
    ['Bundesgesetzblatt Teil III, Nr. 62 aus 2013', 'BGBl. III Nr. 62/2013'],
    ['Bundesgesetzblatt Teil eins, 165 aus 1999', 'BGBl. I 165/1999'],
    ['Bundesgesetzblatt Teil eins, , Nr 165 aus 1999', 'BGBl. I Nr. 165/1999'],
    ['Bundesgesetzblatt Teil eins, Nummer 165 aus 1999', 'BGBl. I Nr. 165/1999'],
    ['Bundesgesetzblatt Nr.165 aus 1999', 'BGBl. Nr. 165/1999'],
    ['Bundesgesetzblatt römisch zwei. Nr. 261 aus 2010', 'BGBl. II Nr. 261/2010'],
    ['Bundesgesetzblatt roemisch drei Nr. 62 aus 2013', 'BGBl. III Nr. 62/2013'],
    ['BGBl römisch eins 2008/2', 'BGBl. I 2/2008'],
    ['Bundesgesetzblatt Nr. 194 aus 1961', 'BGBl. Nr. 194/1961'],
    ['Bundesgesetzblatt 1999 Nummer 165', 'BGBl. Nr. 165/1999'],
    ['Bundesgesetzblatt Teil eins 1999 Nr. 165', 'BGBl. I Nr. 165/1999'],
    ['Landesgesetzblatt Nr. 40 aus 2026', 'LGBl. Nr. 40/2026'],
    ['Landesgesetzblatt 51 aus 1992', 'LGBl. 51/1992'],
    ['Landesgesetzblatt für Wien Nr. 39 aus 1987', 'LGBl. für Wien Nr. 39/1987'],
    ['LGBl. für Wien Nr. 39 aus 1987', 'LGBl. für Wien Nr. 39/1987'],
    ['LGBl.Nr. 64 aus 2010', 'LGBl. Nr. 64/2010'],
    ['LGBlNÖ Nr. 72 aus 2016', 'LGBlNÖ Nr. 72/2016'],
    ['LGBlBgld. Nummer 3 aus 1976', 'LGBlBgld. Nr. 3/1976'],
    ['BGBl.I Nr 120 aus 2016', 'BGBl. I Nr. 120/2016'],
    ['Reichsgesetzblatt Nr. 189 aus 1902', 'RGBl. Nr. 189/1902'],
    ['Reichs-Gesetz-Blatt Nr. 189 aus 1902', 'RGBl. Nr. 189/1902'],
    ['Reichs-gesetzblatt Nr. 189 aus 1902', 'RGBl. Nr. 189/1902'],
    ['Reichsgesetz-blatt Nr. 189 aus 1902', 'RGBl. Nr. 189/1902'],
    ['REICHS-GESETZBLATT Nr. 189 aus 1902', 'RGBl. Nr. 189/1902'],
    ['reichsgesetz-blatt 189 aus 1902', 'RGBl. 189/1902'],
    ['RGBl. Nr. 337 aus 1914', 'RGBl. Nr. 337/1914'],
    ['RGBl. 1916 Nummer 427', 'RGBl. Nr. 427/1916'],
    ['Staatsgesetzblatt Nr. 1 aus 1945', 'StGBl. Nr. 1/1945'],
    ['StGBl. Nr. 211 aus 1919', 'StGBl. Nr. 211/1919'],
    ['GBlÖ Nr. 49 aus 1940', 'GBlÖ Nr. 49/1940'],
    ['dRGBl. römisch eins S 807 aus 1938', 'dRGBl. I S 807/1938'],
    [
      'Bundesgesetzblatt Teil eins, Nr. 165 aus 1999, zuletzt geändert durch Bundesgesetzblatt Teil eins, Nr. 70 aus 2024',
      'BGBl. I Nr. 165/1999, zuletzt geändert durch BGBl. I Nr. 70/2024',
    ],
    [
      'Paragraph 6, DSG, Bundesgesetzblatt Teil eins, Nr. 165 aus 1999',
      'Paragraph 6, DSG, BGBl. I Nr. 165/1999',
    ],
    [
      'dRGBl. römisch eins S 807 aus 1938, zuletzt geändert durch Bundesgesetzblatt Teil eins, Nr. 46 aus 2025',
      'dRGBl. I S 807/1938, zuletzt geändert durch BGBl. I Nr. 46/2025',
    ],
  ])('normalizes "%s" → "%s"', (input, expected) => {
    expect(normalizeSpelledGazettes(input, CURRENT_YEAR)).toBe(expected);
  });

  it.each([
    'Bundesgesetzblattgesetz',
    'Bundesgesetz über das Bundesgesetzblatt 2004',
    'Verlautbarung der Verordnungen der Cybersicherheitsbehörde im Bundesgesetzblatt II',
    'Index zum Landesgesetzblatt für Tirol',
    'BGBl. I Nr. 165/1999',
    'BGBl. I 1999 Nr. 165',
    'RGBl. 1916 Nr. 427',
    'BGBI. I Nr. 33/2013',
    'dRGBl. I 1938 Nr. 1',
    'LGBl. 8240/2-0',
    '§ 6 DSG',
  ])('leaves "%s" byte-for-byte unchanged', (input) => {
    expect(normalizeSpelledGazettes(input, CURRENT_YEAR)).toBe(input);
  });

  it.each<[string, (n: number) => string]>([
    [
      'repeated "Bundesgesetzblatt Teil " without numbers',
      (n) => 'Bundesgesetzblatt Teil '.repeat(Math.floor(n / 23)),
    ],
    [
      'repeated commas and spaces after Teil eins',
      (n) => `Bundesgesetzblatt Teil eins${', '.repeat(Math.floor(n / 2))}Nr. 165 aus 1999`,
    ],
    [
      'repeated commas without a trailing number',
      (n) => `Bundesgesetzblatt Teil eins${', '.repeat(Math.floor(n / 2))}x`,
    ],
    [
      'repeated "Bundesgesetzblatt 1999 " without aus',
      (n) => 'Bundesgesetzblatt 1999 '.repeat(Math.floor(n / 23)),
    ],
    [
      'long digit run before aus',
      (n) => `Bundesgesetzblatt Teil eins, Nr. ${'1'.repeat(n)} aus 1999`,
    ],
    [
      'long digit run after aus',
      (n) => `Bundesgesetzblatt Teil eins, Nr. 165 aus ${'1'.repeat(n)}`,
    ],
    [
      'repeated spelled-out gazette chains',
      (n) =>
        'Bundesgesetzblatt Teil eins, Nr. 165 aus 1999, zuletzt geändert durch '.repeat(
          Math.floor(n / 70),
        ),
    ],
    [
      'one long line ending in a break',
      (n) => `${'Bundesgesetzblatt Teil '.repeat(Math.floor(n / 23))}\ny`,
    ],
    [
      'breaks throughout separators',
      (n) => `Bundesgesetzblatt${'  \r\n'.repeat(Math.floor(n / 4))}Teil eins, Nr. 165 aus 1999`,
    ],
  ])('stays linear (5k–320k) on %s', { timeout: 0 }, (_label, build) => {
    expectLinearNormalization(build);
  });
});
