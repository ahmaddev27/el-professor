import { describe, expect, it } from 'vitest';
import { generateFullMonth, type FullMonthDriver, type FullMonthResult } from '../simulatedRides/fullMonth';
import { noRealTrips } from '../simulatedRides/realTrips';
import { buildSimulatedStundennachweise } from '../simulatedRides/stundennachweisFromSim';
import { buildFahrtenbuchZip, summaryOfSet } from '../simulatedRides/stundennachweisZip';
import type { GeoPoint, PoolAddress } from '../simulatedRides/types';
import { formatPlanHours, planningNoticeLine, type MonthlyPlanStundennachweis } from '../monthlyPlanStundennachweis';
import {
  HOURS_SUMMARY_COLUMNS,
  READING_NOTES,
  STATUTE_BOX,
  buildMonthlyHoursSummary,
  createdLabel,
  summaryHours,
  type BuildMonthlyHoursSummaryInput,
} from './monthlyHoursSummary';
import { buildMonthlyHoursSummaryDoc, renderMonthlyHoursSummaryPdf } from './monthlyHoursSummaryPdf';
import { syntheticPool } from '../../test-utils/syntheticPool';

/** Everything here is invented data; TZ is Europe/Berlin through vitest.config.ts. */

const BASE: GeoPoint = { lat: 51.1657, lon: 7.0671 };
const POOL: PoolAddress[] = syntheticPool(2500, { zip: '42651', city: 'Solingen', center: BASE });
const VEHICLES = [
  { id: '11111111-1111-4111-8111-111111111111', plate: 'XX-TB1', type: 'Mietwagen' },
  { id: '22222222-2222-4222-8222-222222222222', plate: 'XX-TB2', type: 'Mietwagen' },
];
const FULL_TIME = { planning_min_salary: 2000, planning_max_salary: 2300, planning_hourly_rate: 13, allowed_weekdays: [1, 2, 3, 4, 5] } as const;
const DRIVERS: FullMonthDriver[] = [
  { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Fahrer Alpha', ...FULL_TIME },
  { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Fahrer Beta', ...FULL_TIME },
];

function month(): FullMonthResult {
  const out = generateFullMonth({
    year: 2026, month: 9, base: BASE, pool: POOL, vehicles: VEHICLES, drivers: DRIVERS, driverNotesMap: new Map(),
    seed: 4242, shiftsPerVehicleDay: 3, realTrips: noRealTrips(),
  });
  if (!out.ok) throw new Error('generation refused');
  return out.result;
}

const GENERATED_AT = new Date('2026-12-09T09:05:00Z');
const result = month();
const set = buildSimulatedStundennachweise(result, GENERATED_AT);
const NUMBERS = new Map([[DRIVERS[0].id, '1001']]);

const idx = (key: string) => HOURS_SUMMARY_COLUMNS.findIndex(c => c.key === key);

/** A sheet shaped like the builder's, for the pagination and wording cases. */
function fakeSheet(i: number, grundlohn = 600): MonthlyPlanStundennachweis {
  return {
    driverId: `drv-${i}`, driverName: `Fahrer Nummer ${String(i).padStart(2, '0')}`,
    days: [{ workedMinutes: grundlohn }], assignedBlockCount: 1, exportable: true, problems: [],
    totals: { grundlohn, nachtarbeit: 0, nacht04: 0, sonntag: 0, feiertag: 0, weihnachten: 0, samstag: 0 },
  } as unknown as MonthlyPlanStundennachweis;
}

function input(over: Partial<BuildMonthlyHoursSummaryInput> = {}): BuildMonthlyHoursSummaryInput {
  return {
    year: 2026, month: 9, companyName: 'DEMO Monatsplanung GmbH', generatedAt: GENERATED_AT,
    sheets: [fakeSheet(1), fakeSheet(2)], withheld: [], personalnummerByDriverId: new Map(),
    provenance: { kind: 'planung' }, ...over,
  };
}

const pdfText = async (blob: Blob): Promise<string> => Buffer.from(await blob.arrayBuffer()).toString('latin1');
const pagesOf = (text: string): number => (text.match(/\/Type \/Page\n/g) ?? []).length;

describe('1. the nine columns', () => {
  it('are exactly these headers, in this order', () => {
    expect(HOURS_SUMMARY_COLUMNS.map(c => c.header)).toEqual([
      'Nr.', 'Personalnr.', 'Fahrername', 'Grundlohn',
      'Nacht 23–06 Uhr (ohne LA 1501 · LA 1500)', 'Nacht 00–04 Uhr (LA 1501)', 'Sonntag (LA 1510)',
      'Feiertag (gesetzlich; 31.12. ab 14 Uhr)', 'Weihn. / 1. Mai (24.12. ab 14 Uhr)',
    ]);
  });

  it('carry no Arbeitstage and no Std. Gesamt header', () => {
    const headers = HOURS_SUMMARY_COLUMNS.map(c => c.header);
    expect(headers).toHaveLength(9);
    expect(headers).not.toContain('Arbeitstage');
    expect(headers).not.toContain('Std. Gesamt');
  });

  it('name no Samstag, anywhere in the printed text', async () => {
    const summary = buildMonthlyHoursSummary(input());
    const everything = [
      ...summary.columns.map(c => c.header), ...summary.noticeLines, summary.title, summary.periodLine,
      summary.subtitle, summary.footerLine, ...READING_NOTES,
      ...STATUTE_BOX.rows.flat(), STATUTE_BOX.closing, ...summary.rows.flatMap(r => r.cells), ...summary.summe,
    ].join('\n');
    expect(everything).not.toMatch(/Samstag/);
    expect(await pdfText(renderMonthlyHoursSummaryPdf(summary))).not.toMatch(/Samstag/);
  });
});

/**
 * Review 2 of 27.12.2026: the header counted the columns of before Arbeitstage went (a79ecd77), so the box
 * "davon (Zuschlagsstunden …)" began one column to the right and the five lines of "Nacht 23–06 Uhr" ran out of
 * their cell. Read from what the page draws: its rectangles and text lines, in mm from the top left of the page.
 */
describe('1a. the table header is drawn over the columns there are', () => {
  const K = 72 / 25.4;
  const PAGE_H = 297;
  const near = (a: number, b: number) => Math.abs(a - b) < 0.01;
  const firstPage = (): string => {
    const raw = buildMonthlyHoursSummaryDoc(buildMonthlyHoursSummary(input())).output();
    return [...raw.matchAll(/stream\n([\s\S]*?)\nendstream/g)].map(m => m[1]).find(s => s.includes('BT')) ?? '';
  };
  const rectsOf = (page: string) => [...page.matchAll(/([\d.-]+) ([\d.-]+) ([\d.-]+) ([\d.-]+) re/g)]
    .map(m => m.slice(1).map(Number))
    .map(([x, y, w, h]) => ({ x: x / K, top: PAGE_H - y / K, w: w / K, h: -h / K }));
  /** The text lines drawn, with their baseline; WinAnsi's en dash read back as one. */
  const linesOf = (page: string) => [...page.matchAll(/([\d.-]+) ([\d.-]+) Td\n\(((?:\\.|[^\\)])*)\) Tj/g)]
    .map(m => ({ x: Number(m[1]) / K, y: PAGE_H - Number(m[2]) / K, text: m[3].replace(/\\(.)/g, '$1').replace(/\x96/g, '–') }));

  function header() {
    const page = firstPage();
    const rects = rectsOf(page);
    const left = Math.min(...rects.map(r => r.x));
    const top = rects.find(r => near(r.x, left))!.top;
    const row = rects.filter(r => near(r.top, top));
    const full = Math.max(...row.map(r => r.h));
    const group = row.find(r => r.h < full)!;
    const cells = rects.filter(r => near(r.top, top + group.h));
    return { page, row, full, group, cells, right: Math.max(...row.map(r => r.x + r.w)) };
  }

  it('the box "davon" begins at the first subset column and spans to the right edge', () => {
    const { row, full, group, cells, right } = header();
    expect(cells).toHaveLength(HOURS_SUMMARY_COLUMNS.filter(c => c.subset).length);
    expect(row.filter(r => near(r.h, full))).toHaveLength(HOURS_SUMMARY_COLUMNS.filter(c => !c.subset).length);
    expect(group.x).toBeCloseTo(Math.min(...cells.map(c => c.x)), 2);
    expect(group.x).toBeCloseTo(Math.max(...row.filter(r => near(r.h, full)).map(r => r.x + r.w)), 2);
    expect(group.x + group.w).toBeCloseTo(right, 2);
    expect(Math.max(...cells.map(c => c.x + c.w))).toBeCloseTo(right, 2);
  });

  it('the header is as high as the longest subset header needs, and each one\'s lines stay in its cell', () => {
    const { page, cells } = header();
    const subset = HOURS_SUMMARY_COLUMNS.filter(c => c.subset);
    const drawn = linesOf(page);
    const rows = cells.map((c, i) => {
      const own = drawn.filter(l => l.x >= c.x && l.x <= c.x + c.w && Math.abs(l.y - (c.top + c.h / 2)) < 20 && subset[i].header.includes(l.text));
      expect(own.map(l => l.text).join(' '), `column ${i}`).toBe(subset[i].header);
      return own.map(l => l.y);
    });
    const lineH = Math.min(...rows.flatMap(ys => ys.slice(1).map((y, i) => y - ys[i])));
    const most = Math.max(...rows.map(ys => ys.length));
    // "Nacht 23–06 Uhr (ohne LA 1501 · LA 1500)", the first subset column, needs the most lines.
    expect(rows[0]).toHaveLength(most);
    cells.forEach((c, i) => {
      expect(rows[i].length * lineH, `column ${i}`).toBeLessThanOrEqual(c.h);
      for (const y of rows[i]) expect(y > c.top && y < c.top + c.h, `column ${i} at ${y.toFixed(2)}`).toBe(true);
    });
    expect(cells[0].h).toBeLessThan((most + 1) * lineH);
  });
});

describe('1b. the statute box reads the rate table of the product', () => {
  it('prints the five rows with the two afternoons named', () => {
    expect(STATUTE_BOX.rows).toEqual([
      ['Nacht 23–06 (LA 1500)', '23:00–24:00 und 04:00–06:00 Uhr; 00:00–04:00 Uhr, wenn die Nachtarbeit ab 0 Uhr begann', '25 %'],
      ['Nacht 00–04 (LA 1501)', '00:00–04:00 Uhr, wenn die Nachtarbeit vor 0 Uhr begann', '40 %'],
      ['Sonntag (LA 1510)', 'Sonntag; bis 04:00 Uhr des Folgetags, wenn die Arbeit vor 0 Uhr begann', '50 %'],
      ['Feiertag', 'gesetzlicher Feiertag und 31.12. ab 14:00 Uhr; bis 04:00 Uhr des Folgetags, wenn die Arbeit vor 0 Uhr begann', '125 %'],
      ['Weihn. / 1. Mai', '24.12. ab 14:00 Uhr, 25.12., 26.12. und 01.05.; bis 04:00 Uhr des Folgetags, wenn die Arbeit vor 0 Uhr begann', '150 %'],
    ]);
  });

  it('says on the paper when 00:00–04:00 is 40 % and when it carries Sunday or holiday time (§ 3b Abs. 3, owner 09.12.2026)', () => {
    expect(READING_NOTES[4]).toContain('Nacht 00–04 zählt nur Arbeit, die vor 0 Uhr begann');
    expect(READING_NOTES[4]).toContain('bis 04:00 Uhr des Folgetags unter Sonntag bzw. Feiertag');
  });

  it('keeps the closing sentence and note 3 names both afternoons', () => {
    expect(STATUTE_BOX.closing).toContain('Das Blatt weist nur Stunden aus; den Zuschlagssatz wendet die Lohnabrechnung an.');
    expect(READING_NOTES[2]).toContain('24.12. ab 14:00');
    expect(READING_NOTES[2]).toContain('31.12. ab 14:00');
  });
});

describe('2. one source: every figure is the sheet’s own', () => {
  const summary = summaryOfSet(result, set, GENERATED_AT, { companyName: 'DEMO Monatsplanung GmbH', personalnummerByDriverId: NUMBERS });

  it('simulator: each row equals formatPlanHours of the sheet the ZIP renders', () => {
    expect(summary.rows).toHaveLength(set.sheets.length);
    set.sheets.forEach((s, i) => {
      const t = s.sheet.totals;
      const h = (m: number) => formatPlanHours(m) || '0,00';
      expect(summary.rows[i].cells.slice(idx('total'))).toEqual([
        h(t.grundlohn), h(t.nachtarbeit), h(t.nacht04), h(t.sonntag), h(t.feiertag), h(t.weihnachten),
      ]);
      expect(summary.rows[i].cells[idx('driverName')]).toBe(s.driverName);
    });
  });

  it('simulator: the sheet’s Grundlohn is also what its PDF rows add up to', () => {
    for (const s of set.sheets) expect(s.sheet.totals.grundlohn).toBe(s.exportData.totals.grundlohn);
  });

  it('the Summe row adds each column over the drivers, never across', () => {
    const sum = (pick: (m: MonthlyPlanStundennachweis) => number) => set.sheets.reduce((a, s) => a + pick(s.sheet), 0);
    expect(summary.summe[idx('total')]).toBe(summaryHours(sum(m => m.totals.grundlohn)));
    expect(summary.summe[idx('night04')]).toBe(summaryHours(sum(m => m.totals.nacht04)));
    expect(summary.summe[idx('driverName')]).toBe(`Summe (${set.sheets.length} Fahrer)`);
  });

  it('a zero prints 0,00, never blank', () => {
    expect(summaryHours(0)).toBe('0,00');
    expect(summaryHours(90)).toBe('1,50');
  });
});

describe('3. who is in, who is named, who is blank', () => {
  it('a driver left out is listed under the table and is not summed', () => {
    const summary = buildMonthlyHoursSummary(input({ withheld: [{ driverName: 'Fahrer Gesperrt', reasons: ['Die Zahlen sind unvollständig.'] }] }));
    expect(summary.notIncluded).toEqual(['Nicht enthalten: Fahrer Gesperrt – Die Zahlen sind unvollständig.']);
    expect(summary.rows.map(r => r.cells[idx('driverName')])).not.toContain('Fahrer Gesperrt');
    expect(summary.summe[idx('total')]).toBe('20,00');
    expect(summary.summe[idx('driverName')]).toBe('Summe (2 Fahrer)');
  });

  it('Personalnr. is the number from the driver file, blank when missing, never an id', () => {
    const summary = buildMonthlyHoursSummary(input({
      sheets: [fakeSheet(1), fakeSheet(2)], personalnummerByDriverId: new Map([['drv-1', ' 1007 ']]),
    }));
    expect(summary.rows[0].cells[idx('personalnummer')]).toBe('1007');
    expect(summary.rows[1].cells[idx('personalnummer')]).toBe('');
    expect(summary.rows.flatMap(r => r.cells)).not.toContain('drv-2');
  });

  it('the simulator summary prints the number only for the driver that has one', () => {
    const summary = summaryOfSet(result, set, GENERATED_AT, { companyName: '', personalnummerByDriverId: NUMBERS });
    const alpha = summary.rows.find(r => r.driverId === DRIVERS[0].id);
    const beta = summary.rows.find(r => r.driverId === DRIVERS[1].id);
    expect(alpha?.cells[idx('personalnummer')]).toBe('1001');
    expect(beta?.cells[idx('personalnummer')]).toBe('');
  });
});

describe('4. hours only', () => {
  it('prints no euro sign, no rate and no percentage outside the statute box', async () => {
    const summary = buildMonthlyHoursSummary(input());
    const outside = [
      ...summary.noticeLines, summary.title, summary.periodLine, summary.subtitle, summary.footerLine,
      ...summary.columns.map(c => c.header), ...summary.rows.flatMap(r => r.cells), ...summary.summe, ...READING_NOTES,
    ].join('\n');
    expect(outside).not.toMatch(/[€%]|EUR|Euro|Stundenlohn/);
    const text = await pdfText(renderMonthlyHoursSummaryPdf(summary));
    expect(text).not.toMatch(/€|EUR/);
    // The only percent signs in the file are the five ceilings of the statute box.
    // (the file's own %PDF and %%EOF lines are not drawn text, so count shown strings only)
    expect((text.match(/\([^)\n]*%[^)\n]*\) Tj/g) ?? []).length).toBe(STATUTE_BOX.rows.length);
  });
});

describe('5. the markers follow the provenance', () => {
  it('simulated: the SIMULIERT notice in the header and the stamp on every page', async () => {
    const summary = buildMonthlyHoursSummary(input({ provenance: { kind: 'simuliert', shifts: 75, rides: 744 } }));
    expect(summary.simulated).toBe(true);
    expect(summary.noticeLines[0]).toContain('SIMULIERT');
    expect(summary.footerLine).toContain('Datenstand: simulierter Monat, 75 Schichten, 744 Fahrten');
    const many = buildMonthlyHoursSummary(input({
      sheets: Array.from({ length: 40 }, (_, i) => fakeSheet(i + 1)), provenance: { kind: 'simuliert', shifts: 1, rides: 1 },
    }));
    const text = await pdfText(renderMonthlyHoursSummaryPdf(many));
    const pages = pagesOf(text);
    expect(pages).toBeGreaterThanOrEqual(2);
    // top and bottom of every page
    expect((text.match(/SIMULIERT/g) ?? []).length).toBeGreaterThanOrEqual(pages * 2);
  });

  it('plan: the PLANUNG notice is the first header line, and nothing says SIMULIERT', async () => {
    const summary = buildMonthlyHoursSummary(input());
    expect(summary.simulated).toBe(false);
    expect(summary.noticeLines[0]).toBe(planningNoticeLine(GENERATED_AT));
    expect(summary.footerLine).toContain('Datenstand: bestätigter Monatsplan');
    expect(await pdfText(renderMonthlyHoursSummaryPdf(summary))).not.toContain('SIMULIERT');
  });

  it('the footer carries the Berlin clock, whatever the host zone', () => {
    expect(createdLabel(new Date('2026-12-09T09:05:00Z'))).toBe('Erstellt: 09.12.2026 10:05');
    expect(createdLabel(new Date('2026-07-01T22:30:00Z'))).toBe('Erstellt: 02.07.2026 00:30');
  });
});

describe('6. the page flow never drops a driver', () => {
  it('28 drivers fit one page', () => {
    const summary = buildMonthlyHoursSummary(input({ sheets: Array.from({ length: 28 }, (_, i) => fakeSheet(i + 1)) }));
    expect(buildMonthlyHoursSummaryDoc(summary).getNumberOfPages()).toBe(1);
  });

  it.each([40, 90])('%i drivers take at least two pages, each with the table header, and every name is printed', async count => {
    const sheets = Array.from({ length: count }, (_, i) => fakeSheet(i + 1));
    const summary = buildMonthlyHoursSummary(input({ sheets }));
    const doc = buildMonthlyHoursSummaryDoc(summary);
    const text = await pdfText(doc.output('blob'));
    const pages = doc.getNumberOfPages();
    expect(pages).toBeGreaterThanOrEqual(2);
    expect(pagesOf(text)).toBe(pages);
    // Every page that holds rows repeats the header; a last page of notes alone need not.
    const headers = (text.match(/\(Fahrername\)/g) ?? []).length;
    expect(headers).toBeGreaterThanOrEqual(2);
    expect(headers).toBeGreaterThanOrEqual(pages - 1);
    for (const s of sheets) expect(text).toContain(`(${s.driverName})`);
    // Every row sits on a page: a row drawn below the bottom edge has a y near or under zero.
    const ys = [...text.matchAll(/ ([\d.-]+) Td\n\(Fahrer Nummer \d+\) Tj/g)].map(m => Number(m[1]));
    expect(ys).toHaveLength(sheets.length);
    expect(Math.min(...ys)).toBeGreaterThan(40);
    for (let p = 1; p <= pages; p++) expect(text).toContain(`(Seite ${p} / ${pages})`);
    expect(summary.summe[idx('driverName')]).toBe(`Summe (${count} Fahrer)`);
  });
});

describe('6b. pagination rules that a long month or a long name could break', () => {
  const planText = async (count: number, over: Partial<BuildMonthlyHoursSummaryInput> = {}) => {
    const sheets = Array.from({ length: count }, (_, i) => fakeSheet(i + 1));
    const summary = buildMonthlyHoursSummary(input({ sheets, ...over }));
    const doc = buildMonthlyHoursSummaryDoc(summary);
    return { doc, summary, text: await pdfText(doc.output('blob')) };
  };

  it('the PLANUNG notice is on every page of a long plan summary', async () => {
    const { doc, text } = await planText(90);
    expect(doc.getNumberOfPages()).toBeGreaterThanOrEqual(2);
    expect(planningNoticeLine(GENERATED_AT)).toContain('PLANUNG / VORSCHAU');
    expect((text.match(/\(PLANUNG \/ VORSCHAU /g) ?? []).length).toBe(doc.getNumberOfPages());
  });

  it.each([60, 90])('a %i-character driver name is printed in full, never cut', async length => {
    const name = 'Q'.repeat(length);
    const sheets = [fakeSheet(1), { ...fakeSheet(2), driverName: name } as MonthlyPlanStundennachweis];
    const doc = buildMonthlyHoursSummaryDoc(buildMonthlyHoursSummary(input({ sheets })));
    const text = await pdfText(doc.output('blob'));
    const printed = [...text.matchAll(/\((Q+)\) Tj/g)].map(m => m[1]).join('');
    expect(printed).toBe(name);
  });

  it('the Summe row never stands alone on a page, whatever the driver count', async () => {
    for (let count = 28; count <= 130; count++) {
      const { doc, text } = await planText(count);
      const pages = doc.getNumberOfPages();
      const pageStreams = text.split('endstream').filter(p => p.includes(' Tj'));
      expect(pageStreams).toHaveLength(pages);
      const summePage = pageStreams.findIndex(p => p.includes('(Summe \\('));
      expect(summePage, `count ${count}`).toBeGreaterThanOrEqual(0);
      const rowsOnSummePage = (pageStreams[summePage].match(/\(Fahrer Nummer \d+\) Tj/g) ?? []).length;
      expect(rowsOnSummePage, `count ${count} of ${pages}`).toBeGreaterThanOrEqual(Math.min(3, count));
      const summeY = Number(/ ([\d.-]+) Td\n\(Summe \\\(/.exec(text)?.[1]);
      expect(summeY, `count ${count}: the Summe row stays above the bottom edge`).toBeGreaterThan(40);
    }
  });
});

describe('6c. an empty set', () => {
  it('a month whose every driver is withheld prints zero rows and Summe (0 Fahrer)', async () => {
    const empty = summaryOfSet(result, { ...set, sheets: [], withheld: [{ driverId: 'w1', driverName: 'Zurueckgehalten Eins', reasons: ['Grund'] }] }, GENERATED_AT, { companyName: 'DEMO', personalnummerByDriverId: NUMBERS });
    expect(empty.rows).toHaveLength(0);
    expect(empty.summe[idx('driverName')]).toBe('Summe (0 Fahrer)');
    const text = await pdfText(renderMonthlyHoursSummaryPdf(empty));
    expect(text).toContain('(Summe \\(0 Fahrer\\)) Tj');
    expect(text).toContain('Zurueckgehalten Eins');
  });
});

describe('7. the ZIP entry is the same summary', () => {
  it('the ZIP renders the summary of the very set it draws the sheets from', async () => {
    let seen: { rows: { driverId: string }[] } | undefined;
    await buildFahrtenbuchZip(result, GENERATED_AT, {
      fetchWorkbook: async () => new Blob(['x']),
      renderPdf: () => new Blob(['p']),
      renderSummaryPdf: s => { seen = s; return new Blob(['s']); },
    }, { companyName: 'DEMO', personalnummerByDriverId: NUMBERS });
    expect(seen?.rows.map(r => r.driverId)).toEqual(set.sheets.map(s => s.driverId));
  });
});
