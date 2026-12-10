import { describe, expect, it } from 'vitest';
import { buildDriverDayRows, bundeslandFromSettingsRead, classifyPiece, type FinPiece } from './finalizePdfRows';
import { splitAtLocalMidnight } from './localDayWindow';

/**
 * The finalized Stundennachweis rows: holidays from the company's Bundesland, all five premium
 * columns from the classifier per day piece (begun at the original block's start).
 * Mutation control (run by hand): force `isHol` false in buildDriverDayRows; the shading test fails.
 */
const at = (d: string, t: string) => new Date(`${d}T${t}`).getTime();

function piecesOf(driver: string, startMs: number, endMs: number, bundesland: string | null): FinPiece[] {
  return splitAtLocalMidnight(startMs, endMs).map((p, i) => ({
    block_id: `b${startMs}_${i}`, driver_id: driver, driver_name: 'DEMO', service_date: p.dateKey,
    block_start_ms: p.startMs, block_end_ms: p.endMs, duration_minutes: p.minutes,
    premium: classifyPiece(p.startMs, p.endMs, startMs, bundesland),
  }));
}
function dateMapOf(pieces: FinPiece[]): Map<string, FinPiece[]> {
  const m = new Map<string, FinPiece[]>();
  for (const p of pieces) m.set(p.service_date, [...(m.get(p.service_date) ?? []), p]);
  return m;
}

describe('Finalize: holidays on the sheet', () => {
  const pieces = [
    ...piecesOf('d', at('2026-10-03', '10:00:00'), at('2026-10-03', '16:00:00'), 'NW'),
    ...piecesOf('d', at('2026-12-25', '10:00:00'), at('2026-12-25', '16:00:00'), 'NW'),
  ];
  const { rows, totals } = buildDriverDayRows(dateMapOf(pieces), 'NW');
  const row = (m: number, d: number) => rows.find(r => r.date.getMonth() === m && r.date.getDate() === d)!;

  it('03.10. and 25.12. carry Feiertag hours and are shaded; Weihn. only on 25.12.', () => {
    expect([row(9, 3).feiertag, row(9, 3).weihnachten, row(9, 3).isHol]).toEqual(['6,00', '0,00', true]);
    expect([row(11, 25).feiertag, row(11, 25).weihnachten, row(11, 25).isHol]).toEqual(['6,00', '6,00', true]);  // the 150 class is a subset of the holiday seconds
    expect(row(9, 3).sonntag).toBe('0,00');
  });

  it('the totals carry them (Sunday excludes holiday time: 03.10.2026 is a Saturday, 25.12. a Friday)', () => {
    expect([totals.feiertag, totals.weihnachten, totals.sonntag]).toEqual([720, 360, 0]);
  });

  it('no Bundesland still finds the national days', () => {
    const r = buildDriverDayRows(dateMapOf(piecesOf('d', at('2026-10-03', '10:00:00'), at('2026-10-03', '16:00:00'), null)), null);
    expect(r.rows[0].isHol).toBe(true);
  });
});

describe('Finalize: columns are the classifier\'s buckets', () => {
  it('Sun 22:00 to Mon 03:00 split at midnight: night 25 / 40 by the block start, Nr. 2 carry as Sunday', () => {
    const { rows, totals } = buildDriverDayRows(dateMapOf(piecesOf('d', at('2026-03-08', '22:00:00'), at('2026-03-09', '03:00:00'), 'NW')), 'NW');
    // Sun 22-24 night25 2 h; Mon 00-03 night40 3 h (begun before 0 Uhr), and Sunday (Nr. 2) 3 h on Monday.
    expect([totals.nachtarbeit, totals.nacht04, totals.sonntag]).toEqual([120, 180, 300]);
    expect(rows[1].sonntag).toBe('3,00');
  });
});

describe('Finalize: the holiday carry past midnight is printed', () => {
  // Mutation control (run by hand): drop the previous day from holidaySetForSpan; this test fails.
  it('NRW 01.05.2026 22:00 to 02.05. 03:00: Feiertag and Weihn. 2 h then 3 h, Nacht 0-4 3 h', () => {
    const { rows } = buildDriverDayRows(dateMapOf(piecesOf('d', at('2026-05-01', '22:00:00'), at('2026-05-02', '03:00:00'), 'NW')), 'NW');
    expect([rows[0].feiertag, rows[0].weihnachten, rows[1].feiertag, rows[1].weihnachten, rows[1].nachtarbeit04])
      .toEqual(['2,00', '2,00', '3,00', '3,00', '3,00']);
  });
});

describe('Finalize: the settings read', () => {
  it('an error throws, no row is null, a row is its state', () => {
    expect(() => bundeslandFromSettingsRead(null, { message: 'boom' })).toThrow('boom');
    expect(bundeslandFromSettingsRead(null, null)).toBeNull();
    expect(bundeslandFromSettingsRead({ state: 'NW' }, null)).toBe('NW');
    expect(bundeslandFromSettingsRead({ state: null }, null)).toBeNull();
  });
});
