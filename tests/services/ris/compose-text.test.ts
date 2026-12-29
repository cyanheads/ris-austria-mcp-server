/**
 * @fileoverview Composing the decomposed letters in caller text (#177): what is composed, what is
 * left as written, and the time on caller-sized text. Fully offline.
 * @module tests/services/ris/compose-text.test
 */

import { describe, expect, it } from 'vitest';

import { composeText } from '@/services/ris/compose-text.js';

describe('composeText (#177)', () => {
  it.each([
    ['A\u0308rztegesetz 1998', 'Ärztegesetz 1998'],
    ['fu\u0308nfter Fall', 'fünfter Fall'],
    ['LGBlNO\u0308 Nr. 72/2016', 'LGBlNÖ Nr. 72/2016'],
    // Two marks on one letter compose into the one character that carries both.
    ['Vie\u0302\u0323t', 'Vi\u1EC7t'],
    // Composed and decomposed letters in one text.
    ['Ärzte- und Zahna\u0308rztegesetz', 'Ärzte- und Zahnärztegesetz'],
  ])('%j → %j', (text, composed) => {
    expect(composeText(text)).toBe(composed);
  });

  it.each([
    ['an ohm sign', '100 \u2126'],
    ['an ångström sign', '5 \u212B'],
    ['a kelvin sign', '300 \u212A'],
    ['a mark with no character before it', '\u0308Arzt'],
    ['a mark that composes with nothing', 'q\u0308'],
    ['plain text', '§ 6 DSG'],
    ['an empty string', ''],
  ])('leaves %s as written', (_what, text) => {
    expect(composeText(text)).toBe(text);
  });

  it('composes beside a symbol without rewriting the symbol', () => {
    expect(composeText('Widersta\u0308nde 100 \u2126')).toBe('Widerstände 100 \u2126');
  });

  it('composes a letter carrying 30 marks and leaves one carrying 31 as written', () => {
    expect(composeText(`a\u0308${'\u0301'.repeat(29)}`)).toBe(`ä${'\u0301'.repeat(29)}`);
    const over = `a\u0308${'\u0301'.repeat(30)}`;
    expect(composeText(over)).toBe(over);
  });

  it.each<[string, (size: number) => string]>([
    ['plain letters', (n) => 'a'.repeat(n)],
    ['decomposed letters', (n) => 'a\u0308'.repeat(n / 2)],
    ['diacritic shape A', (n) => `a${'\u0301'.repeat(n)}`],
    ['diacritic shape B', (n) => `a${'\u0301\u0323'.repeat(n / 2)}`],
    ['diacritic shape C', (n) => `a${'\u0301'.repeat(30)}`.repeat(n / 31)],
    ['one long line ending in a break', (n) => `${'a\u0308 1'.repeat(n / 4)}\ny`],
    ['line breaks throughout', (n) => 'u\u0308 \r\n'.repeat(n / 5)],
  ])(
    'stays linear on %s',
    (_shape, make) => {
      const cpuMs = (text: string) => {
        const start = process.threadCpuUsage();
        let runs = 0;
        let ms = 0;
        do {
          composeText(text);
          runs++;
          const { user, system } = process.threadCpuUsage(start);
          ms = (user + system) / 1_000;
        } while (ms < 10);
        return ms / runs;
      };
      for (let size = 5_000; size <= 320_000; size *= 2) {
        expect(cpuMs(make(size)), `${size} characters`).toBeLessThan(250);
      }
      const [small, large] = [make(5_000), make(320_000)];
      // The least growth of five pairs, each timing both sizes back to back.
      expect(Math.min(...[0, 1, 2, 3, 4].map(() => cpuMs(large) / cpuMs(small)))).toBeLessThan(256);
    },
    0,
  );
});
