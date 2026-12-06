import { describe, expect, it } from 'vitest';
import {
  ausgleichDisclosureFromSettings,
  ausgleichDisclosureLines,
  ausgleichSettingsOf,
  type PdfAusgleichDisclosure,
} from './stundennachweisPdfExport';

/**
 * What a Monatsplanung Stundennachweis prints about the driver's Ausgleich
 * (brief of 06.12.2026, default 6): the total, what was placed on days, and
 * what was not. German in every UI language: the sheet is a statutory record.
 */

const FULL: PdfAusgleichDisclosure = { totalMinutes: 150, amountCents: 3500, placedMinutes: 135, daysUsed: 5, remainderMinutes: 15 };

describe('ausgleichDisclosureLines', () => {
  it('names the total with its euros, the days and the rest', () => {
    expect(ausgleichDisclosureLines(FULL)).toEqual([
      'Ausgleichsstunden: 2,50 Std (35,00 €), Lohnart 1000 ohne Zuschläge.',
      'Davon 2,25 Std auf 5 Arbeitstage verteilt: Beginn vor der ersten oder Ende nach der letzten Fahrt des Tages verschoben, in der Spalte Grundlohn enthalten.',
      '15 Minuten nicht auf Tage verteilbar: in den Ausgleichsstunden enthalten, nicht in der Summe der Tage.',
    ]);
  });

  it('says one Arbeitstag, and leaves out the rest line when nothing is left', () => {
    expect(ausgleichDisclosureLines({ ...FULL, totalMinutes: 30, placedMinutes: 30, daysUsed: 1, remainderMinutes: 0, amountCents: null })).toEqual([
      'Ausgleichsstunden: 0,50 Std, Lohnart 1000 ohne Zuschläge.',
      'Davon 0,50 Std auf 1 Arbeitstag verteilt: Beginn vor der ersten oder Ende nach der letzten Fahrt des Tages verschoben, in der Spalte Grundlohn enthalten.',
    ]);
  });

  it('prints the total and the rest when nothing could be placed', () => {
    expect(ausgleichDisclosureLines({ ...FULL, placedMinutes: 0, daysUsed: 0, remainderMinutes: 150 })).toEqual([
      'Ausgleichsstunden: 2,50 Std (35,00 €), Lohnart 1000 ohne Zuschläge.',
      '150 Minuten nicht auf Tage verteilbar: in den Ausgleichsstunden enthalten, nicht in der Summe der Tage.',
    ]);
  });

  it('prints nothing without an Ausgleich, so every other sheet is unchanged', () => {
    expect(ausgleichDisclosureLines(undefined)).toEqual([]);
    expect(ausgleichDisclosureLines(null)).toEqual([]);
    expect(ausgleichDisclosureLines({ ...FULL, totalMinutes: 0 })).toEqual([]);
  });

  it('never prints an amount that is not whole cents', () => {
    expect(ausgleichDisclosureLines({ ...FULL, amountCents: 35.5 })[0]).toBe('Ausgleichsstunden: 2,50 Std, Lohnart 1000 ohne Zuschläge.');
  });
});

describe('generation_settings_json.ausgleich: saved and read back', () => {
  it('round-trips through the stored shape', () => {
    const stored = { ausgleich: ausgleichSettingsOf(FULL) };
    expect(stored.ausgleich).toEqual({ total_min: 150, amount_cents: 3500, placed_min: 135, days: 5, remainder_min: 15 });
    expect(ausgleichDisclosureFromSettings(JSON.parse(JSON.stringify(stored)))).toEqual(FULL);
  });

  it('stores null for a driver without one, and reads nothing back', () => {
    expect(ausgleichSettingsOf(undefined)).toBeNull();
    expect(ausgleichDisclosureFromSettings({ ausgleich: null })).toBeUndefined();
  });

  it('reads nothing back from a record of another shape', () => {
    for (const bad of [null, undefined, 'x', [], {}, { ausgleich: 'x' },
      { ausgleich: { ...ausgleichSettingsOf(FULL), total_min: '150' } },
      { ausgleich: { ...ausgleichSettingsOf(FULL), placed_min: -1 } },
      { ausgleich: { ...ausgleichSettingsOf(FULL), days: 1.5 } },
      { ausgleich: { ...ausgleichSettingsOf(FULL), amount_cents: '3500' } }]) {
      expect(ausgleichDisclosureFromSettings(bad)).toBeUndefined();
    }
  });
});
