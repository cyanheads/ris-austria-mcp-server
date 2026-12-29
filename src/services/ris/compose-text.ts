/**
 * @fileoverview Composes the decomposed letters in caller text before it is parsed or sent to
 * RIS. Text copied from a PDF or a macOS file name can write "ü" as "u" plus a combining mark.
 * RIS keeps the two spellings apart, and its own text nearly always holds the composed one: a
 * decomposed "Ärztegesetz" finds none of the 1,473 provisions the composed one does (probed on
 * BrKons, 2026-12-28).
 * @module services/ris/compose-text
 */

/**
 * A character and the combining marks after it, up to 30 of them — Unicode's stream-safe limit,
 * far past any written language, which bounds each composition.
 */
const MARKED_CHARACTER = /\P{M}\p{M}{1,30}(?!\p{M})/gu;

/**
 * `text` with each decomposed letter composed (NFC), so both spellings read alike. A longer run
 * of marks stays as written, and so does everything that carries no combining mark: normalizing
 * the whole string would also rewrite symbols RIS indexes as distinct, such as the ohm sign.
 */
export function composeText(text: string): string {
  return text.replace(MARKED_CHARACTER, (marked) => marked.normalize('NFC'));
}
