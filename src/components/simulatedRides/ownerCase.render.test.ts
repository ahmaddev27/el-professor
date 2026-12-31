import { createElement } from 'react';
import { act, create, type ReactTestInstance } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import { buildFixtureMonth, FIXTURE_DRIVERS } from '../../../scripts/lib/reportFixture';
import { translate } from '../../i18n';
import type { StructuredNote } from '../../utils/monatsplanungPhase3';
import { bookRows } from '../../utils/simulatedRides/monthWorkbook';
import { readRealTrips, type RealTripRow } from '../../utils/simulatedRides/realTrips';
import { shiftsIntoRealTripRest } from '../../test-utils/realTripRest';

/**
 * Brief 26.12.2026, test 15: the owner's case as one fixture. A kontrolle note that must be in the plan,
 * one date, a live link to a ride, its times stored reversed (06:00 to 03:00), and one exported ride at 04:41.
 * The book holds exactly that row for that driver on that day, labelled IMPORTIERT; the outcome is
 * `real_rides`; the panel shows the export hint. Every name, plate and address is invented.
 *
 * Mutation controls, each run by hand against the one source file named and seen to fail here:
 * - realBookRows.ts, `mergeBookRows` returning the generated rows only: "the book holds exactly that row".
 * - noteObligationBuild.ts, `realRides` counted as 0: "the outcome is real_rides" and the panel line.
 * - NoteObligationsPanel.tsx, the `real_rides` branch removed: "the panel shows the export hint".
 */
const lang = vi.hoisted(() => ({ values: new Map<string, unknown>() }));
vi.mock('../../contexts/LanguageContext', async () => {
  const { translate: tr } = await import('../../i18n');
  if (!lang.values.has('de')) {
    lang.values.set('de', {
      language: 'de',
      t: (key: never, vars?: never) => tr('de', key, vars),
      tPlural: (keys: { one: never; other: never }, count: number, vars?: never) =>
        tr('de', count === 1 ? keys.one : keys.other, { ...(vars ?? {}), count } as never),
    });
  }
  return { useTranslation: () => lang.values.get('de') };
});
const { NoteObligationsPanel } = await import('./NoteObligationsPanel');

const DRIVER = FIXTURE_DRIVERS[2];
const NOTE_ID = 'note-owner-case';
const TRIP_ID = 'trip-owner-case';

const stored = (): Record<string, unknown> => ({
  'Vorreservierte Fahrt': 'Nein', Zielort: 'Testweg 9, 40210 Demostadt', Abholort: 'Testweg 2, 40210 Demostadt', Zahlungsart: 'Bar',
  Kilometer: 7.31, Trinkgeld: '\\N', Fahrpreis: 21.5, Fahrername: DRIVER.name, Fahrzeugtyp: 'Kombi', Kennzeichen: 'xx test 9',
  'Uhrzeit des Fahrtendes': '2026-10-12 05:01:00.000', 'Uhrzeit des Fahrtbeginns': '2026-10-12 04:41:00.000',
  'Standort des Fahrzeugs bei Auftragsuebermittlung': '51.101000 7.002000', Fahrtstatus: 'abgeschlossen', 'Datum der Fahrt': '2026-10-12',
  'Geplante Abholzeit': '\\N', 'Uhrzeit der Auftragsuebermittlung': '2026-10-12 04:35:00.000', 'Datum/Uhrzeit Auftragseingang': '2026-10-12 04:34:00.000',
});

const trip: RealTripRow = {
  id: TRIP_ID, import_id: 'import-invented', trip_date: '2026-10-12', start_at: '2026-10-12T02:41:00Z', end_at: '2026-10-12T03:01:00Z',
  start_time: '04:41', end_time: '05:01', original_driver_id: DRIVER.id, original_driver_name: DRIVER.name, car_identifier: 'XX-TEST-1',
  route_start: 'Teststrasse 1, 40210 Demostadt', route_end: 'Teststrasse 5, 40210 Demostadt', price_amount: '21.50', tip_amount: null,
  cash_amount: '21.50', online_amount: '0.00', action_amount: '0.00', is_canceled: false, trip_status: 'completed', declined_fee_cents: null,
  source_row_key: 'invented:owner-case', is_simulated: false, raw_data_json: stored(), order_transmitted_at: '2026-10-12T02:35:00Z',
};

const ownerNote = (over: Partial<StructuredNote> = {}): StructuredNote => ({
  id: NOTE_ID, driver_id: DRIVER.id, note_type: 'kontrolle', note_text: 'Kontrolle, Fahrt dazu verknuepft',
  note_planning_behavior: 'must_include_in_plan', is_full_day: false, start_date: '2026-10-12', end_date: '2026-10-12',
  note_date: '2026-10-12T08:00:00+00:00', start_time: '06:00', end_time: '03:00', ...over,
} as StructuredNote);

const month = (note: StructuredNote, links = new Map([[NOTE_ID, [TRIP_ID]]])) => buildFixtureMonth({
  year: 2026, month: 10, seed: 4711,
  extra: {
    driverNotesMap: new Map([[DRIVER.id, [note]]]),
    noteTripLinks: links,
    realTrips: readRealTrips({
      year: 2026, month: 10, rows: [trip], timeZone: 'Europe/Berlin', operatingDayStartHour: 4,
      drivers: FIXTURE_DRIVERS.map(d => ({ id: d.id, name: d.name })),
    }),
  },
});

const textOf = (node: ReactTestInstance | string): string => (typeof node === 'string' ? node : node.children.map(textOf).join(''));
const panelText = (result: Awaited<ReturnType<typeof month>>) => {
  let tree!: ReturnType<typeof create>;
  act(() => { tree = create(createElement(NoteObligationsPanel, { result })); });
  return textOf(tree.root);
};

describe('test 15: the owner case, end to end', () => {
  it('the book holds exactly that row for the driver on that day, labelled SIMULIERT', async () => {
    const result = await month(ownerNote());
    const rows = bookRows(result);
    const real = rows.filter(r => r[18] === 'SIMULIERT' && String(r[6]).includes('2026-10-12 04:41:00'));
    expect(real).toHaveLength(1);
    expect(real[0][10]).toBe(DRIVER.name);
    expect(String(real[0][6])).toBe('2026-10-12 04:41:00.000');
    // Simulated rides may fill that day around it (28.12.2026), never over it or the driver's rest.
    expect(result.realTrips?.trips.filter(t => t.driverId === DRIVER.id)).toHaveLength(1);
    expect(shiftsIntoRealTripRest(result, DRIVER.id)).toEqual([]);
  });

  it('the outcome is real_rides, flagged for the contradictory time', async () => {
    const [o] = (await month(ownerNote())).noteObligations;
    expect(o).toMatchObject({ noteId: NOTE_ID, driverId: DRIVER.id, outcome: 'real_rides', realRides: 1, timeContradictory: true });
    expect(o.days).toEqual(['2026-10-12']);
  });

  it('the panel shows the export hint', async () => {
    const text = panelText(await month(ownerNote()));
    expect(text).toContain(translate('de', 'simrides.cal.obligation.real.next' as never));
  });

  it('control: without the link and the real ride the same note is not reported as real_rides', async () => {
    const result = await buildFixtureMonth({ year: 2026, month: 10, seed: 4711, extra: { driverNotesMap: new Map([[DRIVER.id, [ownerNote()]]]) } });
    expect(result.noteObligations[0]?.outcome).not.toBe('real_rides');
    expect(bookRows(result).some(r => r[18] === 'IMPORTIERT')).toBe(false);
  });
});
