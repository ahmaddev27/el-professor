/**
 * Sheets described by what their columns hold, turned into a version 2 payload.
 *
 * Every refusal is an `ExportServiceError` of the same shape the service
 * answers with, so it reaches the user as the same sentence and no file exists.
 * A cell that does not fit its column is refused here rather than posted: a
 * value silently written as something else is a wrong figure in a record.
 */
import { ExportServiceError, type ExportFailureDetail } from '../lib/exportService';
import {
  CONTRACT_LIMITS,
  STYLED_CONTRACT_VERSION,
  STYLED_LIMITS,
  type ColumnKind,
  type Letterhead,
  type StyledCell,
  type StyledColumn,
  type StyledSheet,
  type StyledWorkbookPayload,
} from '../lib/workbookContract';
import { stripBidiIsolates } from './stripBidiIsolates';

export interface StyledSheetInput {
  name: string;
  title: string;
  subtitle?: string;
  meta?: readonly string[];
  columns: readonly StyledColumn[];
  rows: readonly (readonly unknown[])[];
  totals?: { label: string; cells: readonly unknown[] };
  notes?: readonly string[];
}

export interface StyledWorkbookInput {
  sheets: readonly StyledSheetInput[];
  letterhead?: Letterhead;
  pageLabel?: string;
}

type Where = Pick<ExportFailureDetail, 'sheet' | 'row' | 'column'>;

function refuse(code: string, where: Where = {}): never {
  throw new ExportServiceError('rejected', { code, ...where });
}

function words(value: string, limit: number, where: Where = {}): string {
  const clean = stripBidiIsolates(value);
  if (clean.length > limit) refuse('cell_too_long', where);
  return clean;
}

function lines(values: readonly string[], count: number, length: number, where: Where): string[] {
  if (values.length > count) refuse('too_many_rows', where);
  return values.map(value => words(value, length, where));
}

// ─── Cells ────────────────────────────────────────────────────────────────────

const PLAIN_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const WALL_DATETIME = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2})?)$/;
const ZONED = /^\d{4}-\d{2}-\d{2}[T ].*(Z|[+-]\d{2}(:?\d{2})?)$/;
const CLOCK = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/;

function isRealDate(value: string): boolean {
  const parts = PLAIN_DATE.exec(value);
  if (!parts) return false;
  const [year, month, day] = parts.slice(1).map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

const BERLIN = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Berlin',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

/** An instant as Berlin wall time, `YYYY-MM-DDTHH:MM:SS`; null when it is none. */
export function berlinWallTime(instant: Date): string | null {
  if (Number.isNaN(instant.getTime())) return null;
  const part = Object.fromEntries(BERLIN.formatToParts(instant).map(p => [p.type, p.value]));
  return `${part.year}-${part.month}-${part.day}T${part.hour}:${part.minute}:${part.second}`;
}

function wallTime(value: unknown): string | null {
  if (value instanceof Date) return berlinWallTime(value);
  if (typeof value !== 'string') return null;
  if (ZONED.test(value)) return berlinWallTime(new Date(value));
  const wall = WALL_DATETIME.exec(value);
  return wall && isRealDate(wall[1]) && CLOCK.test(wall[2]) ? `${wall[1]}T${wall[2]}` : null;
}

function dateCell(value: unknown, where: Where): StyledCell {
  const day = typeof value === 'string' && isRealDate(value) ? value : wallTime(value)?.slice(0, 10);
  return day ? { t: 'd', v: day } : refuse('invalid_cell', where);
}

function dateTimeCell(value: unknown, where: Where): StyledCell {
  const moment = wallTime(value);
  return moment ? { t: 'd', v: moment } : refuse('invalid_cell', where);
}

function timeCell(value: unknown, where: Where): StyledCell {
  return typeof value === 'string' && CLOCK.test(value) ? { t: 'tm', v: value } : refuse('invalid_cell', where);
}

function numberCell(value: unknown, kind: ColumnKind, where: Where): StyledCell {
  if (typeof value !== 'number') return refuse('invalid_cell', where);
  // NaN and Infinity are "no figure", never a nought.
  if (!Number.isFinite(value)) return null;
  if (kind === 'integer' && !Number.isInteger(value)) return refuse('invalid_cell', where);
  // Money is whole cents; this only drops float noise from a sum of euros.
  return kind === 'money' ? Math.round(value * 100) / 100 : value;
}

function cell(value: unknown, kind: ColumnKind, where: Where): StyledCell {
  if (value === null || value === undefined || value === '') return null;
  if (kind === 'text') return words(String(value), CONTRACT_LIMITS.maxStringLength, where);
  if (kind === 'date') return dateCell(value, where);
  if (kind === 'datetime') return dateTimeCell(value, where);
  if (kind === 'time') return timeCell(value, where);
  return numberCell(value, kind, where);
}

// ─── Sheets ───────────────────────────────────────────────────────────────────

function row(values: readonly unknown[], columns: readonly StyledColumn[], where: Where): StyledCell[] {
  if (values.length !== columns.length) refuse('invalid_cell', where);
  return values.map((value, i) => cell(value, columns[i].kind, { ...where, column: i + 1 }));
}

function columnsOf(input: StyledSheetInput): StyledColumn[] {
  const count = input.columns.length;
  if (count < 1 || count > CONTRACT_LIMITS.maxColumns) refuse('too_many_columns', { sheet: input.name });
  return input.columns.map(column => ({
    header: words(column.header, STYLED_LIMITS.maxTitleLength, { sheet: input.name }),
    kind: column.kind,
  }));
}

function totalsOf(input: StyledSheetInput): StyledSheet['totals'] {
  if (!input.totals) return undefined;
  const where = { sheet: input.name };
  if (input.totals.cells[0] !== null) refuse('invalid_cell', where);
  return {
    label: words(input.totals.label, STYLED_LIMITS.maxTitleLength, where),
    cells: row(input.totals.cells, input.columns, where),
  };
}

function sheetOf(input: StyledSheetInput): StyledSheet {
  const where = { sheet: input.name };
  if (input.rows.length > CONTRACT_LIMITS.maxRowsPerSheet) refuse('too_many_rows', where);
  const meta = lines(input.meta ?? [], STYLED_LIMITS.maxMetaLines, STYLED_LIMITS.maxMetaLength, where);
  const notes = lines(input.notes ?? [], STYLED_LIMITS.maxNotes, STYLED_LIMITS.maxNoteLength, where);
  const totals = totalsOf(input);
  return {
    name: stripBidiIsolates(input.name),
    layout: 'table',
    title: words(input.title, STYLED_LIMITS.maxTitleLength, where),
    ...(input.subtitle ? { subtitle: words(input.subtitle, STYLED_LIMITS.maxTitleLength, where) } : {}),
    ...(meta.length ? { meta } : {}),
    columns: columnsOf(input),
    rows: input.rows.map((values, i) => row(values, input.columns, { ...where, row: i + 1 })),
    ...(totals ? { totals } : {}),
    ...(notes.length ? { notes } : {}),
  };
}

function letterheadOf(letterhead: Letterhead): Letterhead {
  const count = letterhead.lines.length;
  if (count < 1 || count > STYLED_LIMITS.maxLetterheadLines) refuse('too_many_rows');
  return {
    lines: letterhead.lines.map(line => ({
      role: line.role,
      text: words(line.text, STYLED_LIMITS.maxLetterheadLineLength),
    })),
    ...(letterhead.logo ? { logo: letterhead.logo } : {}),
  };
}

/** Header, data and totals cells together: the service counts the same. */
function cellCount(sheet: StyledSheetInput): number {
  return sheet.columns.length * (1 + sheet.rows.length + (sheet.totals ? 1 : 0));
}

export function buildStyledWorkbook(input: StyledWorkbookInput): StyledWorkbookPayload {
  if (input.sheets.length < 1 || input.sheets.length > CONTRACT_LIMITS.maxSheets) refuse('too_many_cells');
  const cells = input.sheets.reduce((sum, sheet) => sum + cellCount(sheet), 0);
  if (cells > CONTRACT_LIMITS.maxCells) refuse('too_many_cells');
  return {
    version: STYLED_CONTRACT_VERSION,
    ...(input.letterhead ? { letterhead: letterheadOf(input.letterhead) } : {}),
    ...(input.pageLabel
      ? { pageLabel: words(input.pageLabel, STYLED_LIMITS.maxPageLabelLength) }
      : {}),
    sheets: input.sheets.map(sheetOf),
  };
}
