/** Typed cells by column kind, and every refusal made before anything is posted. */
import { describe, expect, it } from 'vitest';
import { ExportServiceError } from '../lib/exportService';
import { CONTRACT_LIMITS, STYLED_LIMITS, type ColumnKind } from '../lib/workbookContract';
import { buildStyledWorkbook, type StyledSheetInput } from './styledWorkbookPayload';

function sheet(extra: Partial<StyledSheetInput> = {}): StyledSheetInput {
  return { name: 'Liste', title: 'Liste', columns: [{ header: 'A', kind: 'text' }], rows: [], ...extra };
}

function cells(kind: ColumnKind, values: unknown[]) {
  const built = buildStyledWorkbook({
    sheets: [sheet({ columns: [{ header: 'A', kind }], rows: values.map(v => [v]) })],
  });
  return built.sheets[0].rows.map(r => r[0]);
}

function refusal(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ExportServiceError);
    return (error as ExportServiceError).detail.code;
  }
  return 'accepted';
}

describe('cells by kind', () => {
  it('text: strings and numbers as strings, a formula kept as text, isolates stripped', () => {
    expect(cells('text', ['x', null, 7, '=SUM(A1)', '\u2068ا\u2069'])).toEqual(['x', null, '7', '=SUM(A1)', 'ا']);
  });

  it.each(['number', 'number3', 'integer', 'kilometres'] as const)('%s keeps finite numbers only', kind => {
    expect(cells(kind, [12, 0, NaN, Infinity, null, ''])).toEqual([12, 0, null, null, null, null]);
    expect(refusal(() => cells(kind, ['12']))).toBe('invalid_cell');
  });

  it('refuses a fraction in an integer column', () => {
    expect(refusal(() => cells('integer', [1.5]))).toBe('invalid_cell');
  });

  it('money is euros to the cent', () => {
    expect(cells('money', [0.1 + 0.2, 55.1])).toEqual([0.3, 55.1]);
  });

  it('percent is the stored fraction, never times a hundred', () => {
    expect(cells('percent', [0.42])).toEqual([0.42]);
  });

  it('date keeps a stored day and reads an instant in Berlin', () => {
    expect(cells('date', ['2026-09-14', '2026-09-14T22:30:00Z', null])).toEqual([
      { t: 'd', v: '2026-09-14' },
      { t: 'd', v: '2026-09-15' },
      null,
    ]);
    expect(refusal(() => cells('date', ['2026-02-30']))).toBe('invalid_cell');
    expect(refusal(() => cells('date', ['14.09.2026']))).toBe('invalid_cell');
  });

  it('datetime is Berlin wall time, winter and summer', () => {
    expect(cells('datetime', ['2026-01-02T10:00:00+00:00', '2026-07-02T10:00:00Z', '2026-07-02T10:00'])).toEqual([
      { t: 'd', v: '2026-01-02T11:00:00' },
      { t: 'd', v: '2026-07-02T12:00:00' },
      { t: 'd', v: '2026-07-02T10:00' },
    ]);
  });

  it('time is HH:MM', () => {
    expect(cells('time', ['23:59', '04:00:00'])).toEqual([{ t: 'tm', v: '23:59' }, { t: 'tm', v: '04:00:00' }]);
    expect(refusal(() => cells('time', ['24:00']))).toBe('invalid_cell');
  });
});

describe('the sheet', () => {
  it('passes letterhead, page label, meta, totals and notes through', () => {
    const built = buildStyledWorkbook({
      letterhead: { lines: [{ text: 'Muster Mietwagen GmbH', role: 'name' }] },
      pageLabel: 'Seite {page} von {pages}',
      sheets: [
        sheet({
          columns: [{ header: 'A', kind: 'text' }, { header: 'B', kind: 'money' }],
          meta: ['Erstellt am 01.02.2026'],
          totals: { label: 'Gesamt', cells: [null, 3] },
          notes: ['Hinweis'],
        }),
      ],
    });
    expect(built.version).toBe(2);
    expect(built.letterhead?.lines).toHaveLength(1);
    expect(built.pageLabel).toBe('Seite {page} von {pages}');
    expect(built.sheets[0]).toMatchObject({
      layout: 'table',
      meta: ['Erstellt am 01.02.2026'],
      totals: { label: 'Gesamt', cells: [null, 3] },
      notes: ['Hinweis'],
    });
  });

  it('an empty list keeps its header', () => {
    expect(buildStyledWorkbook({ sheets: [sheet()] }).sheets[0]).toMatchObject({ columns: [{ header: 'A' }], rows: [] });
  });

  it('the first totals cell holds the label, so it must be null', () => {
    const run = () => buildStyledWorkbook({ sheets: [sheet({ totals: { label: 'G', cells: ['x'] } })] });
    expect(refusal(run)).toBe('invalid_cell');
  });

  it.each([
    ['too many columns', sheet({ columns: Array(CONTRACT_LIMITS.maxColumns + 1).fill({ header: 'h', kind: 'text' }) }), 'too_many_columns'],
    ['too many rows', sheet({ rows: Array(CONTRACT_LIMITS.maxRowsPerSheet + 1).fill(['x']) }), 'too_many_rows'],
    ['a title too long', sheet({ title: 't'.repeat(STYLED_LIMITS.maxTitleLength + 1) }), 'cell_too_long'],
    ['too many meta lines', sheet({ meta: Array(STYLED_LIMITS.maxMetaLines + 1).fill('m') }), 'too_many_rows'],
    ['a row of the wrong width', sheet({ rows: [['x', 'y']] }), 'invalid_cell'],
  ])('refuses %s before posting', (_name, input, code) => {
    expect(refusal(() => buildStyledWorkbook({ sheets: [input] }))).toBe(code);
  });

  it('counts every cell of every sheet against one budget', () => {
    const columns = Array(5).fill({ header: 'h', kind: 'text' });
    const rows = Array(CONTRACT_LIMITS.maxCells / 10).fill(Array(5).fill('x'));
    const run = () => buildStyledWorkbook({ sheets: [sheet({ columns, rows }), sheet({ columns, rows })] });
    expect(refusal(run)).toBe('too_many_cells');
  });
});
