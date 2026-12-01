/**
 * Text bound for a workbook cell carries no bidi isolates.
 *
 * In Arabic, `translate()` wraps each value of a sentence that holds an arrow
 * in FIRST STRONG ISOLATE and POP DIRECTIONAL ISOLATE (U+2068/U+2069), so the
 * screen orders the sentence right to left around its values. In a cell they
 * are invisible characters a person searching or sorting the sheet cannot see,
 * and the file is a record. So an export strips the four isolate controls
 * (U+2066..U+2069: LRI, RLI, FSI, PDI) where it builds its row text. Never in
 * the dictionaries and never in `translate()`: the screen keeps its isolates.
 * Text without one is returned unchanged, byte for byte.
 */
const BIDI_ISOLATES = /[⁦-⁩]/g;

export function stripBidiIsolates(text: string): string {
  return text.replace(BIDI_ISOLATES, '');
}
