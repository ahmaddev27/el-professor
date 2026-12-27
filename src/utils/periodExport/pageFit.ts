/**
 * How a short document fills its one page. A table of one or five rows drawn at the size of a full page leaves half the
 * sheet empty under it (owner, 27.12.2026), so such a document gets larger type, then taller rows, and what room is
 * still left goes above and below it in equal parts. A document that needs more than one page is drawn as it always was.
 *
 * Pure arithmetic: the caller measures, this module decides.
 */
export interface PageFit {
  /** Factor on every type size and line height between the title and the footer. */
  scale: number;
  /** Extra height of every table row, in mm; half of it above the text. */
  air: number;
}

export interface Measured {
  /** Height of everything between the title and the footer, in mm. */
  height: number;
  /** Table rows that `air` makes taller, headers not counted. */
  rows: number;
  /** Lines per row and note, headers not counted: larger type may not wrap a text that stood on fewer lines. */
  lines: number[];
  /** False when a word had to be cut to fit its column. */
  whole: boolean;
}

export const PLAIN: PageFit = { scale: 1, air: 0 };

/** 9.5 pt becomes at most 11.9 pt: larger type than that reads like a poster, not like a statement. */
const SCALES = [1.25, 1.2, 1.15, 1.1, 1.05];
/** Extra room in a row, in mm, that still reads as one table. */
const MAX_AIR = 6;
/** Kept free so that a rounding error of the sums never starts a second page. */
const SLACK = 0.1;

export interface FittedPage {
  fit: PageFit;
  /** Free room above the table, in mm; the same is left below it. */
  offset: number;
}

/** Decides the sizes of a page from the room under its title, `available` mm, and what each size would measure. */
export type PageFitter = (available: number, measure: (fit: PageFit) => Measured) => FittedPage;

export const fitPage: PageFitter = (available, measure) => {
  const room = available - SLACK;
  const plain = measure(PLAIN);
  if (plain.height > room) return { fit: PLAIN, offset: 0 };
  const fits = ({ height, lines, whole }: Measured) =>
    whole && height <= room && lines.every((count, i) => count <= plain.lines[i]);
  let chosen = { scale: PLAIN.scale, measured: plain };
  for (const scale of SCALES) {
    const measured = measure({ scale, air: 0 });
    if (fits(measured)) { chosen = { scale, measured }; break; }
  }
  const { height, rows } = chosen.measured;
  // A page of no row has nothing to make taller; 0 / 0 would make every position NaN.
  const air = rows > 0 ? Math.min(MAX_AIR, (room - height) / rows) : 0;
  return { fit: { scale: chosen.scale, air }, offset: (room - height - air * rows) / 2 };
};
