/**
 * @fileoverview The punctuation that ends the sentence a citation or link was copied from. No RIS
 * identifier needs it: the few ECLIs and abbreviations stored with a closing full stop are found
 * and compared without it.
 * @module services/ris/closing-marks
 */

/** The closing run. It follows another character, which also keeps a long run to one pass. */
const CLOSING_MARKS = /(?<=[^\s.,;:!?…])[\s.,;:!?…]+$/;

/**
 * `text` without the marks closing it ("RS0022961." → "RS0022961"). A bracket or quotation mark
 * is part of the text, and a text of marks alone stays as it is.
 */
export function dropClosingMarks(text: string): string {
  return text.replace(CLOSING_MARKS, '');
}
