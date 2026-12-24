/**
 * The workbook description the browser sends to the export service, version 1.
 *
 * The service (deploy/export-service) writes every operational Excel file with
 * openpyxl, because the companies that receive those files check the writer.
 * This is its input, and the whole input: VALUES and number formats, nothing
 * else. There is deliberately no field for a font, a fill, a border, an
 * alignment, a column width, a freeze pane, a filter or a merge — formatting is
 * plain, and a contract that cannot carry it cannot be talked into it.
 *
 * `deploy/export-service/export_service/contract.json` is the other copy of the
 * number-format list and the limits; `workbookContract.test.ts` fails when the
 * two differ.
 *
 * A cell is `null` (nothing is written), a string (written as a string, never a
 * formula, whatever it starts with), a number, or a tagged object when it needs
 * a number format or is a date.
 */
export const CONTRACT_VERSION = 1;

export const NUMBER_FORMATS = [
  '#,##0.00',
  '#,##0.000',
  '#,##0',
  '#,##0.00\\ "€"',
  '#,##0\\ "km"',
  '0.0%',
  'dd.mm.yyyy',
  'dd.mm.yyyy\\ hh:mm',
  'hh:mm',
] as const;

export type NumberFormat = (typeof NUMBER_FORMATS)[number];

export const CONTRACT_LIMITS = {
  maxBodyBytes: 8388608,
  maxSheets: 20,
  maxRowsPerSheet: 100000,
  maxColumns: 256,
  maxCells: 400000,
  maxStringLength: 32767,
  maxSheetNameLength: 31,
} as const;

export type PayloadCell =
  | null
  | string
  | number
  | { t: 's'; v: string }
  | { t: 'n'; v: number; fmt?: NumberFormat }
  | { t: 'd'; v: string; fmt?: NumberFormat };

export interface PayloadSheet {
  name: string;
  rows: PayloadCell[][];
  /**
   * Row 1 is a header row. The one piece of styling the contract carries,
   * because Uber's own files have it: bold, thin border on all sides, centred.
   * Everything else stays unstyled.
   */
  header?: true;
}

export interface WorkbookPayload {
  version: typeof CONTRACT_VERSION;
  sheets: PayloadSheet[];
}

const KNOWN_FORMATS: ReadonlySet<string> = new Set(NUMBER_FORMATS);

export function isNumberFormat(value: unknown): value is NumberFormat {
  return typeof value === 'string' && KNOWN_FORMATS.has(value);
}

/**
 * Version 2, the company's house style, beside version 1.
 *
 * Version 1 stays for the workbooks that must stay plain (the simulator's, the
 * Fahrtenanalyse report) and for tabs opened before a release. Version 2 still
 * carries no font, colour or width: it says what a column HOLDS (its kind), and
 * the service draws the style from the `styled` block of its contract.json.
 */
export const STYLED_CONTRACT_VERSION = 2;

export const COLUMN_KINDS = {
  text: { format: '@', align: 'left', maxWidth: 50 },
  number: { format: '#,##0.00', align: 'right', maxWidth: 22 },
  number3: { format: '#,##0.000', align: 'right', maxWidth: 22 },
  integer: { format: '#,##0', align: 'right', maxWidth: 22 },
  money: { format: '#,##0.00\\ "€"', align: 'right', maxWidth: 22 },
  percent: { format: '0.0\\ %', align: 'right', maxWidth: 14 },
  kilometres: { format: '#,##0\\ "km"', align: 'right', maxWidth: 22 },
  date: { format: 'dd.mm.yyyy', align: 'center', maxWidth: 14 },
  datetime: { format: 'dd.mm.yyyy\\ hh:mm', align: 'center', maxWidth: 18 },
  time: { format: 'hh:mm', align: 'center', maxWidth: 10 },
} as const;

export type ColumnKind = keyof typeof COLUMN_KINDS;

export const STYLED_LIMITS = {
  maxLetterheadLines: 6,
  maxLetterheadLineLength: 200,
  maxTitleLength: 255,
  maxMetaLines: 4,
  maxMetaLength: 300,
  maxNotes: 10,
  maxNoteLength: 1000,
  maxPageLabelLength: 100,
  maxLogoBase64Length: 700000,
  maxLogoBytes: 524288,
  maxLogoSide: 1000,
} as const;

/**
 * A date, a datetime (Berlin wall time) and a time travel tagged; everything
 * else is the bare value. A percent is the stored fraction, money is euros.
 */
export type StyledCell = null | string | number | { t: 'd'; v: string } | { t: 'tm'; v: string };

export interface LetterheadLine {
  text: string;
  role: 'name' | 'line';
}

export interface Letterhead {
  lines: LetterheadLine[];
  logo?: { png: string };
}

export interface StyledColumn {
  header: string;
  kind: ColumnKind;
}

export interface StyledTotals {
  label: string;
  /** One cell per column; the first holds the label, so it is null. */
  cells: StyledCell[];
}

export interface StyledSheet {
  name: string;
  layout: 'table';
  title: string;
  subtitle?: string;
  meta?: string[];
  columns: StyledColumn[];
  rows: StyledCell[][];
  totals?: StyledTotals;
  notes?: string[];
}

export interface StyledWorkbookPayload {
  version: typeof STYLED_CONTRACT_VERSION;
  letterhead?: Letterhead;
  /** "Seite {page} von {pages}"; the service turns the two into page fields. */
  pageLabel?: string;
  sheets: StyledSheet[];
}
