/**
 * A period document as a styled workbook. It carries what the document model
 * made for the PDF and computes no figure: money travels as the model's own
 * cents, written as euros. The workbook names the company and nobody else.
 */
import type { ColumnKind, StyledWorkbookPayload } from '../../lib/workbookContract';
import { buildStyledWorkbook } from '../styledWorkbookPayload';
import { PAGE_LABEL, TOTALS_LABEL } from './text';

export type WorkbookCell = string | number | null;

export interface PeriodWorkbookInput {
  sheetName: string;
  title: string;
  /** The period and any line the document prints above the table. */
  meta: string[];
  headers: readonly string[];
  kinds: readonly ColumnKind[];
  rows: WorkbookCell[][];
  /** One cell per column, the first the label slot; `null` leaves the cell empty. */
  totals: WorkbookCell[] | null;
  /** Lines below the table, one cell each. */
  notes?: string[];
  companyName: string;
  letterheadLines: string[];
  logoPng: string | null;
}

export const euros = (cents: readonly number[]): number[] => cents.map(value => value / 100);

export function periodWorkbook(input: PeriodWorkbookInput): StyledWorkbookPayload {
  const columns = input.headers.map((header, i) => ({ header, kind: input.kinds[i] }));
  return buildStyledWorkbook({
    sheets: [{
      name: input.sheetName,
      title: input.title,
      meta: input.meta,
      columns,
      rows: input.rows,
      ...(input.totals ? { totals: { label: TOTALS_LABEL, cells: input.totals } } : {}),
      ...(input.notes?.length ? { notes: input.notes } : {}),
    }],
    letterhead: {
      lines: [
        { role: 'name', text: input.companyName },
        ...input.letterheadLines.map(text => ({ role: 'line' as const, text })),
      ],
      ...(input.logoPng ? { logo: { png: input.logoPng } } : {}),
    },
    pageLabel: PAGE_LABEL,
  });
}
