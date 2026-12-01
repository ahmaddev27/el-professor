import { describe, expect, it } from 'vitest';
import { CONTRACT_LIMITS, type PayloadCell, type WorkbookPayload } from '../../lib/workbookContract';
import type { FullMonthResult } from './fullMonth';
import { SIMULATED_FILE_PREFIX, SIMULATED_NOTICE, SIMULATED_SHEET_NAME } from './marker';
import {
  LABEL_HEADER, LABEL_VALUE, SHEET_CANCELLED, SHEET_CHECKS, SHEET_DAYS, SHEET_DECISIONS, SHEET_DRIVERS,
  SHEET_EVENTS, SHEET_RIDES, SHEET_ROUTES, SHEET_SOURCE, SHEET_VEHICLES, TOTAL_LABEL,
  buildMonthReport, contractProblem, labelled, monthTotals, payloadCost, reconcile, totalsByDriver, totalsByVehicle,
} from './monthWorkbook';
import { buildFixtureMonth, closingExtra } from '../../../scripts/lib/reportFixture';
import { buildMonthClosing } from './monthClosing';
import { OPERATIONAL_SHEET_ORDER, buildOperationalReport } from './operationalReport';

/** Invented data only: see reportFixture.ts. */
const month = (year: number, m: number, extra: Partial<Parameters<typeof buildFixtureMonth>[0]> = {}): Promise<FullMonthResult> =>
  buildFixtureMonth({ year, month: m, seed: 4711, ...extra });

type Table = Record<string, PayloadCell>[];

/** Sheets A to H2 live in the operational report since 01.12.2026; the Fahrtenbuch report is one sheet (`fahrtenbuchSheet.test.ts`). */
function readBack(result: FullMonthResult) {
  const report = buildOperationalReport(result);
  const rowsOf = (name: string): PayloadCell[][] => {
    const sheet = report.payload.sheets.find(s => s.name === name);
    if (!sheet) throw new Error(`no sheet ${name}`);
    return sheet.rows;
  };
  const tableOf = (name: string): Table => {
    const [header, ...body] = rowsOf(name);
    return body.map(r => Object.fromEntries(header.map((h, i) => [String(h), r[i] ?? null])));
  };
  return { report, rowsOf, tableOf, names: report.payload.sheets.map(s => s.name) };
}

const cents = (cell: PayloadCell): number => Math.round(Number(cell) * 100);
const sum = (xs: number[]): number => xs.reduce((a, b) => a + b, 0);

const CASES: Array<[string, number, number, number]> = [
  ['31-day month', 2026, 10, 31],
  ['30-day month', 2026, 9, 30],
  ['February of a leap year', 2024, 2, 29],
  ['February of a non-leap year', 2026, 2, 28],
];

describe.each(CASES)('the month report, %s', (_label, year, m, dayCount) => {
  let result: FullMonthResult;
  let book: ReturnType<typeof readBack>;
  it('builds', async () => {
    result = await month(year, m);
    book = readBack(result);
  });

  it('has the sheets in the contracted order and the SIMULIERT notice last', () => {
    expect(book.names).toEqual([...OPERATIONAL_SHEET_ORDER, SIMULATED_SHEET_NAME]);
    expect(book.names[book.names.length - 1]).toBe(SIMULATED_SHEET_NAME);
    for (const name of book.names) expect(name.length).toBeLessThanOrEqual(CONTRACT_LIMITS.maxSheetNameLength);
    expect(book.report.fileName.startsWith(SIMULATED_FILE_PREFIX)).toBe(true);
    expect(book.report.fileName).toContain(`Betriebsbericht_${year}-${String(m).padStart(2, '0')}_4711`);
    expect(book.report.payload.sheets.every(s => s.header === true)).toBe(true);
  });

  it('puts the label in the first column of EVERY row of every sheet', () => {
    for (const sheet of book.report.payload.sheets) {
      if (sheet.name === SIMULATED_SHEET_NAME) {
        expect(sheet.rows).toEqual([[SIMULATED_NOTICE]]);
        continue;
      }
      expect(sheet.rows[0][0], sheet.name).toBe(LABEL_HEADER);
      expect(sheet.rows.length, sheet.name).toBeGreaterThan(1);
      for (const [i, row] of sheet.rows.slice(1).entries()) expect(row[0], `${sheet.name} row ${i + 2}`).toBe(LABEL_VALUE);
    }
  });

  it('keeps every number bare and every cell a string, a number or empty', () => {
    for (const sheet of book.report.payload.sheets) {
      for (const row of sheet.rows) {
        for (const cell of row) {
          expect(cell === null || typeof cell === 'string' || typeof cell === 'number').toBe(true);
          if (typeof cell === 'number') expect(Number.isFinite(cell)).toBe(true);
        }
      }
    }
  });

  it('lists exactly one row per calendar day in sheet B, zero-ride days included', () => {
    const days = book.tableOf(SHEET_DAYS).filter(r => r.Datum !== TOTAL_LABEL);
    expect(days).toHaveLength(dayCount);
    expect(days.map(r => r.Datum)).toEqual(
      Array.from({ length: dayCount }, (_, i) => `${year}-${String(m).padStart(2, '0')}-${String(i + 1).padStart(2, '0')}`),
    );
    const empty = days.filter(r => r['Tag ohne Fahrt'] === 'Ja');
    expect(empty.length).toBeGreaterThan(0);
    for (const row of empty) {
      expect(row.Fahrten).toBe(0);
      expect(String(row.Grund).length).toBeGreaterThan(0);
    }
  });

  it('reconciles the money per day, per driver and per vehicle with the ride sheet, in cents', () => {
    const rides = book.tableOf(SHEET_RIDES);
    const total = sum(rides.filter(r => r.Status === 'abgeschlossen').map(r => cents(r['Fahrpreis (EUR)'])));
    expect(total).toBe(result.revenue.fareCents);
    expect(total).toBeGreaterThan(0);
    for (const [sheet, key] of [[SHEET_DAYS, 'Datum'], [SHEET_DRIVERS, 'Fahrer'], [SHEET_VEHICLES, 'Fahrzeug']] as const) {
      const rows = book.tableOf(sheet);
      const totalRow = rows.find(r => r[key] === TOTAL_LABEL)!;
      expect(cents(totalRow['Fahrpreise (EUR)']), sheet).toBe(total);
      expect(sum(rows.filter(r => r !== totalRow).map(r => cents(r['Fahrpreise (EUR)']))), `${sheet} parts`).toBe(total);
    }
  });

  it('reconciles every measure with no difference, and says so on sheet F', () => {
    for (const row of reconcile(result)) expect(row.partsSum, row.label).toBe(row.total);
    const checks = book.tableOf(SHEET_CHECKS).filter(r => r.Abschnitt === 'Abgleich');
    expect(checks.length).toBeGreaterThan(0);
    expect(checks.every(r => r.Ergebnis === 'OK' && r.Differenz === 0)).toBe(true);
  });

  it('sums rides, tips, cancellation fees and kilometres without double counting', () => {
    const t = monthTotals(result);
    expect(sum(totalsByDriver(result.month.rides, result.provenance.settings).map(x => x.rides))).toBe(t.rides);
    expect(sum(totalsByVehicle(result.month.rides, result.provenance.settings).map(x => x.cancelledFeeCents)))
      .toBe(t.cancelledFeeCents);
    expect(t.rides).toBe(t.completed + t.cancelled);
    expect(t.appFareCents + t.cashFareCents).toBe(t.fareCents);
  });

  it('prints one route row per check, with no summary above the header', () => {
    const rows = book.report.payload.sheets.find(s => s.name === SHEET_ROUTES)!.rows;
    expect(rows).toHaveLength(result.routeChecks.length + 1);
    expect(rows[0][1]).toBe('Gruppierung');
  });

  it('fits the contract, and the cost of this month is below every limit', () => {
    const cost = payloadCost(book.report.payload);
    expect(contractProblem(cost)).toBeNull();
    expect(cost.cells).toBeLessThan(CONTRACT_LIMITS.maxCells);
  });
});

describe('declined and cancelled rides, the final rule of round 6 (no order is declined any more)', () => {
  it('exports zero declined rows, anywhere in the Fahrtenbuch report', async () => {
    const result = await month(2026, 10);
    const book = readBack(result);
    expect(book.tableOf(SHEET_RIDES).filter(r => r.Status === 'abgelehnt')).toHaveLength(0);
    for (const sheet of book.report.payload.sheets) {
      for (const row of sheet.rows) {
        expect(row.some(cell => cell === 'abgelehnt'), sheet.name).toBe(false);
      }
    }
  });

  it('keeps every cancelled ride with the company fee and its financial status', async () => {
    const result = await month(2026, 10);
    const book = readBack(result);
    const cancelled = book.tableOf(SHEET_RIDES).filter(r => r.Status === 'storniert');
    expect(cancelled.length).toBe(result.revenue.counts.cancelled);
    expect(cancelled.length).toBeGreaterThan(0);
    for (const r of cancelled) {
      expect(cents(r['Stornogebuehr (EUR)'])).toBe(600);
      expect(String(r.Finanzstatus)).toContain('Stornogebuehr berechnet');
      expect(cents(r['Fahrpreis (EUR)'])).toBe(0);
    }
    expect(book.tableOf(SHEET_CANCELLED)).toHaveLength(cancelled.length);
    expect(result.revenue.cancelledFeeCents).toBe(cancelled.length * 600);
  });

  it('shows a cancellation without a fee when the company charges none, and still keeps the row', async () => {
    const result = await month(2026, 10, { settings: { cancellationFeeEnabled: false } });
    const cancelled = readBack(result).tableOf(SHEET_RIDES).filter(r => r.Status === 'storniert');
    expect(cancelled.length).toBeGreaterThan(0);
    for (const r of cancelled) {
      expect(cents(r['Stornogebuehr (EUR)'])).toBe(0);
      expect(String(r.Finanzstatus)).toContain('keine Stornogebuehr');
    }
  });

  it('totals the month from its fares and cancellation fees alone', async () => {
    const result = await month(2026, 10);
    const t = monthTotals(result);
    expect(t.fareCents + t.cancelledFeeCents).toBe(result.revenue.fareCents + result.revenue.cancelledFeeCents);
  });
});

/**
 * One share in the files (owner, 29.11.2026). The calendar month used to carry
 * a second one: a seeded 30 to 33 % on the simulated fares, printed in sheet F
 * as basis, rate, amount and remainder beside D1's company share on the
 * imported Uber `umsatz`. It is gone, and these two tests are what keeps it
 * gone: the first reads sheet F, the second every cell of all three workbooks
 * of a month that has D1's share, against the closed list of D1's own labels.
 * A share label that is not D1's, in any sheet, fails the second.
 */
const OLD_SHARE_WORDS = /monatsanteil|beteiligung|grundlage|satz \(%\)|rest, falls abzug|anspruchsberechtigt|weder eine steuer|revenueshare|basisincludes/i;
const SHARE_LABEL = /anteil|satz \(%\)|beteiligung|revenueshare|basisincludes/i;
// The fare tariff's two sentences (01.12.2026) name the share only to say the
// tariff never reads it; they are listed word for word, so a tariff line that
// started to describe a share would fail here like any other.
const TARIFF_NEVER_READS = 'Uber-Umsatz, Unternehmensanteil, Trinkgeld, Bargeld, Einnahmen; der Tarif wird nie an einen Betrag angepasst';
const TARIFF_RULE = 'Tarif aus den echten Fahrten der Firma gemessen (Abschnitt Tarif); nie aus Uber-Umsatz, Anteil, Trinkgeld oder Bargeld, nie an einen Betrag angepasst';
const D1_SOURCE_LABELS = [
  'I Quelle und Einstellungen | Anteil: Bedeutung',
  'I Quelle und Einstellungen | Anteil: Grundlage',
  `I Quelle und Einstellungen | ${TARIFF_NEVER_READS}`,
  'I Quelle und Einstellungen | Unternehmensanteil (D1) - berechnet und angezeigt, nicht gebucht, nicht in den Fahrpreisen',
  'I Quelle und Einstellungen | Unternehmensanteil berechnet (EUR, Summe der Tage)',
];
const ONLY_D1: Record<'report' | 'closing' | 'operational', string[]> = {
  report: [],
  operational: [
    'F Pruefung und Grenzen | Unternehmensanteil',
    'F Pruefung und Grenzen | kein Anteil auf den Fahrpreisen; nur der Unternehmensanteil laut Firmeneinstellung (D1) auf dem importierten Uber-Umsatz, Blatt I Quelle und Einstellungen',
    ...D1_SOURCE_LABELS,
  ],
  closing: [
    'Kalendermonat | Unternehmensanteil (EUR, berechnet, nicht gebucht)',
    'Pruefung und Herkunft | ABGELEITET: Umsatz, Aktionen, Bargeld, Trinkgeld importiert; Anteil berechnet; Fahrpreise simuliert',
    'Pruefung und Herkunft | Anteil',
    'Pruefung und Herkunft | Anteil: Bedeutung',
    'Pruefung und Herkunft | Anteil: Grundlage',
    `Pruefung und Herkunft | ${TARIFF_RULE}`,
    `Pruefung und Herkunft | ${TARIFF_NEVER_READS}`,
    'Pruefung und Herkunft | Unternehmensanteil (D1) - berechnet und angezeigt, nicht gebucht, nicht in den Fahrpreisen',
    'Pruefung und Herkunft | Unternehmensanteil (D1, Entscheidung des Inhabers vom 27.11.2026); ein Prozentsatz des Umsatzes, kein Faktor auf die Fahrpreise',
    'Pruefung und Herkunft | Unternehmensanteil berechnet (EUR, Summe der Tage)',
    'Uber Tagesabgleich | Formelergebnis (EUR, Unternehmensanteil = Umsatz x Satz)',
    'Uber Tagesabgleich | Satz (%)',
    'Uber Tagesabgleich | Unternehmensanteil (EUR, berechnet, nicht gebucht)',
  ],
};

function shareLabels(payload: WorkbookPayload): string[] {
  const seen = new Set<string>();
  for (const sheet of payload.sheets) {
    for (const row of sheet.rows) {
      for (const cell of row) if (typeof cell === 'string' && SHARE_LABEL.test(cell)) seen.add(`${sheet.name} | ${cell}`);
    }
  }
  return [...seen].sort();
}

describe('one share in the files: D1 only (29.11.2026)', () => {
  it('sheet F lists the report\'s revenue from sheet A and no basis, rate, amount or remainder', async () => {
    const result = await month(2026, 10);
    const book = readBack(result);
    const rows = book.tableOf(SHEET_CHECKS);
    expect(rows.map(r => r.Abschnitt)).not.toContain('Einnahmengrundlage und Monatsanteil');
    const revenue = new Map(rows.filter(r => r.Abschnitt === 'Einnahmen des Berichts').map(r => [String(r.Posten), r['Wert / Summe der Teile']]));
    expect([...revenue.keys()]).toEqual([
      'Fahrten im Bericht', 'Abgeschlossen', 'Storniert', 'Fahrpreise (EUR)', 'Stornogebuehren (EUR)', 'Trinkgeld (EUR)',
      'Kilometer', 'Zahlung App (EUR)', 'Zahlung Bar (EUR)', 'Monatssumme Fahrpreise App + Bar (EUR)',
      'Stornogebuehr der Firma (EUR)', 'Unternehmensanteil',
    ]);
    const a = book.tableOf(SHEET_RIDES);
    const completed = a.filter(r => r.Status === 'abgeschlossen');
    expect(cents(revenue.get('Fahrpreise (EUR)') as PayloadCell)).toBe(sum(completed.map(r => cents(r['Fahrpreis (EUR)']))));
    expect(cents(revenue.get('Trinkgeld (EUR)') as PayloadCell)).toBe(sum(completed.map(r => cents(r['Trinkgeld (EUR)']))));
    expect(cents(revenue.get('Stornogebuehren (EUR)') as PayloadCell))
      .toBe(sum(a.filter(r => r.Status === 'storniert').map(r => cents(r['Stornogebuehr (EUR)']))));
    expect(cents(revenue.get('Zahlung App (EUR)') as PayloadCell) + cents(revenue.get('Zahlung Bar (EUR)') as PayloadCell))
      .toBe(result.revenue.fareCents);
    const words = rows.flatMap(r => Object.values(r)).filter(v => typeof v === 'string' && OLD_SHARE_WORDS.test(v));
    expect(words).toEqual([]);
  });

  it('every share label in the report, the closing and the operational report is one of D1\'s', async () => {
    const result = await month(2026, 10, { extra: closingExtra(2026, 10) });
    expect(shareLabels(buildMonthReport(result).payload)).toEqual(ONLY_D1.report);
    expect(shareLabels(buildMonthClosing(result).payload)).toEqual(ONLY_D1.closing);
    expect(shareLabels(buildOperationalReport(result).payload)).toEqual(ONLY_D1.operational);
  });
});

describe('the decisions and the source sheet', () => {
  it('lists the constraint log and every shift decision with the driver resolved by id', async () => {
    const result = await month(2026, 10);
    const book = readBack(result);
    expect(book.tableOf(SHEET_EVENTS)).toHaveLength(result.constraints.length);
    const decisions = book.tableOf(SHEET_DECISIONS);
    expect(decisions).toHaveLength(result.decisions.length);
    expect(decisions.some(d => d.Ergebnis === 'nicht eingeplant' && d.Code === 'driver_blocked_by_note')).toBe(true);
    expect(decisions.some(d => d.Ergebnis === 'eingeplant, zu pruefen')).toBe(true);
    const blocked = decisions.find(d => d.Code === 'driver_blocked_by_note')!;
    expect(blocked.Fahrer).toBe('Fahrer 1');
    expect(decisions.every(d => !String(d.Fahrer).match(/^[0-9a-f]{8}-/))).toBe(true);
  });

  it('names the seed, the generator, the travel source and the routing provenance', async () => {
    const result = await month(2026, 10);
    const rows = readBack(result).tableOf(SHEET_SOURCE);
    const text = rows.map(r => `${r.Angabe} | ${r.Wert}`).join('\n');
    expect(text).toContain(String(result.provenance.seed));
    expect(text).toContain(result.provenance.generatorVersion);
    expect(text).toContain('Fahrzeit gemessen | Ja');
    expect(text).toContain('Routing: berechnete Paare');
    expect(text).toContain('simuliert');
    expect(text).toContain('kein Nachweis');
    expect(text).toContain(SIMULATED_NOTICE);
  });
});

describe('the contract limits', () => {
  it('say in German which limit a too-large month would break', () => {
    const base = { sheets: 11, cells: 1000, maxRows: 10, maxColumns: 10, bytes: 1000 };
    expect(contractProblem(base)).toBeNull();
    expect(contractProblem({ ...base, cells: CONTRACT_LIMITS.maxCells + 1 })).toContain('Zellen');
    expect(contractProblem({ ...base, maxRows: CONTRACT_LIMITS.maxRowsPerSheet + 1 })).toContain('Zeilen');
    expect(contractProblem({ ...base, bytes: CONTRACT_LIMITS.maxBodyBytes + 1 })).toContain('Bytes');
  });

  it('labelled() never lets a blank row through unlabelled', () => {
    expect(labelled([['a'], [], ['b']]).map(r => r[0])).toEqual([LABEL_HEADER, LABEL_VALUE, LABEL_VALUE]);
  });
});
