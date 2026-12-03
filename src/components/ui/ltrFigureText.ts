/**
 * The text form of `LtrFigure`, for a figure passed into a translated sentence.
 * Kept apart from the component so the component file exports components only.
 */
/** LEFT-TO-RIGHT ISOLATE and POP DIRECTIONAL ISOLATE, written as escapes so the source shows them. */
const LEFT_TO_RIGHT_ISOLATE = '\u2066';
const POP_DIRECTIONAL_ISOLATE = '\u2069';

/**
 * The same island as text, for a figure passed into a translated sentence,
 * `t('…', { amount: ltrFigureText(formatEuro(x)) })`. Screen text only: a
 * workbook cell or any other export carries no isolate (CLAUDE.md, Language).
 */
export const ltrFigureText = (figure: string): string =>
  `${LEFT_TO_RIGHT_ISOLATE}${figure}${POP_DIRECTIONAL_ISOLATE}`;
