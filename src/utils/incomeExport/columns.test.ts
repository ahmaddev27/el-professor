import { describe, expect, it } from 'vitest';
import { deriveColumns, sumFigures } from './columns';

const LINE = { bargeldCents: 22626, umsatzCents: 63619, trinkgeldCents: 2800, aktionenCents: 2800 };

describe('Umsatzrechnung columns', () => {
  it('derives the five columns to the cent', () => {
    expect(deriveColumns(LINE)).toEqual({
      bar: 22626, transferred: 43793, tips: 2800, transferTotal: 46593, totalExclTips: 66419,
    });
  });

  it('keeps a negative transfer when the cash is above fare and promotion', () => {
    const columns = deriveColumns({ ...LINE, bargeldCents: 70000 });
    expect(columns.transferred).toBe(-3581);
    expect(columns.transferTotal).toBe(-781);
  });

  it('sums lines before deriving, so totals equal the column sums', () => {
    const totals = deriveColumns(sumFigures([LINE, LINE]));
    expect(totals.transferTotal).toBe(2 * deriveColumns(LINE).transferTotal);
  });
});
