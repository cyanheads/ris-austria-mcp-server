/**
 * @fileoverview The closing marks dropped from a citation or link copied out of a sentence (#147):
 * which run goes, what stays, and the time on caller-sized text. Fully offline.
 * @module tests/services/ris/closing-marks.test
 */

import { describe, expect, it } from 'vitest';

import { dropClosingMarks } from '@/services/ris/closing-marks.js';

describe('dropClosingMarks (#147)', () => {
  it.each([
    ['RS0022961.', 'RS0022961'],
    ['RS0022961,', 'RS0022961'],
    ['RS0022961:', 'RS0022961'],
    ['RS0022961;', 'RS0022961'],
    ['RS0022961!', 'RS0022961'],
    ['RS0022961?', 'RS0022961'],
    ['RS0022961…', 'RS0022961'],
    ['RS0022961 . ', 'RS0022961'],
    ['RS0022961...', 'RS0022961'],
    ['RS0022961 [T3, T7].', 'RS0022961 [T3, T7]'],
    [
      'ECLI:AT:OGH0002:2001:0040OB00028.01Y.0322.000.',
      'ECLI:AT:OGH0002:2001:0040OB00028.01Y.0322.000',
    ],
    ['Geo.\n', 'Geo'],
  ])('%j → %j', (text, kept) => {
    expect(dropClosingMarks(text)).toBe(kept);
  });

  it.each([
    'ECLI:AT:VFGH:2026:G13.2025',
    'RS0022961 [T3, T7]',
    'VwSlg 1809 *',
    '"RS0022961."',
    'AufenthaltsG (NAG)',
    'Ra 2026/03/0027-',
    // Nothing but marks: what is left would be no text to name in an answer.
    '...',
    ' ! ',
    '',
  ])('leaves %j as given', (text) => {
    expect(dropClosingMarks(text)).toBe(text);
  });

  it.each<[string, (size: number) => string, (size: number) => number]>([
    ['a run of closing marks', (n) => `G1${'.'.repeat(n)}`, () => 2],
    ['a run of marks before a letter', (n) => `G1${' .'.repeat(n / 2)}x`, (n) => n + 3],
    ['a run of marks alone', (n) => '.'.repeat(n), (n) => n],
    ['marks between letters', (n) => '.x'.repeat(n / 2), (n) => n],
    ['one long line ending in a break', (n) => `${'§1 x'.repeat(n / 4)}\n`, (n) => n],
    ['line breaks throughout', (n) => `G1${'  \r\n'.repeat(n / 4)}`, () => 2],
  ])(
    'stays linear on %s',
    (_shape, make, kept) => {
      const cpuMs = (text: string) => {
        const start = process.threadCpuUsage();
        let runs = 0;
        let ms = 0;
        do {
          dropClosingMarks(text);
          runs++;
          const { user, system } = process.threadCpuUsage(start);
          ms = (user + system) / 1_000;
        } while (ms < 10);
        return ms / runs;
      };
      for (let size = 5_000; size <= 320_000; size *= 2) {
        const text = make(size);
        expect(dropClosingMarks(text), `${size} characters`).toHaveLength(kept(size));
        expect(cpuMs(text), `${size} characters`).toBeLessThan(150);
      }
      const [small, large] = [make(5_000), make(320_000)];
      // The least growth of five pairs, each timing both sizes back to back.
      expect(Math.min(...[0, 1, 2, 3, 4].map(() => cpuMs(large) / cpuMs(small)))).toBeLessThan(256);
    },
    0,
  );
});
