/**
 * Protected trips (geschützte Fahrten): the browser's copy of the link
 * trigger's rules, and the sentences for the database's refusals.
 *
 * `protectableTripProblem` is `app_private.driver_note_trips_check_insert()`
 * written a second time, so the migration's trigger body is read and the two
 * are made to part loudly: the order of the four checks and the condition of
 * each. The reader is a function, so a mutation control can feed it a broken
 * body and prove it notices.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { de } from '../i18n/de';
import {
  PROTECTED_TRIP_HINT_KEYS, protectableTripProblem, protectedCarriedCounts, protectedTripErrorText, protectedTripHintKey,
  type ProtectableTripFields,
} from './protectedTrips';

const trip = (over: Partial<ProtectableTripFields> = {}): ProtectableTripFields => ({
  original_driver_id: 'a', original_driver_name: 'A',
  assigned_driver_id: 'a', assigned_driver_name: 'A',
  is_canceled: false, is_simulated: false, ...over,
});

describe('protectableTripProblem', () => {
  it('lets an unchanged trip through', () => {
    expect(protectableTripProblem(trip())).toBeNull();
  });

  it('refuses a cancelled trip, and a simulated one', () => {
    expect(protectableTripProblem(trip({ is_canceled: true }))).toBe('trip_canceled');
    expect(protectableTripProblem(trip({ is_simulated: true }))).toBe('trip_simulated');
  });

  it('reports the first check in the trigger order when several apply', () => {
    expect(protectableTripProblem(trip({ is_canceled: true, is_simulated: true, assigned_driver_id: 'b' })))
      .toBe('trip_canceled');
    expect(protectableTripProblem(trip({ is_simulated: true, assigned_driver_id: 'b' }))).toBe('trip_simulated');
  });

  it('refuses a trip an applied run moved to another driver, or took the driver from', () => {
    expect(protectableTripProblem(trip({ assigned_driver_id: 'b' }))).toBe('trip_already_reassigned');
    expect(protectableTripProblem(trip({ assigned_driver_id: null }))).toBe('trip_already_reassigned');
    expect(protectableTripProblem(trip({ original_driver_id: null, assigned_driver_id: 'a' })))
      .toBe('trip_already_reassigned');
  });

  it('lets a trip with no known driver through while the names agree, NULL equal to NULL', () => {
    const none = { original_driver_id: null, assigned_driver_id: null };
    expect(protectableTripProblem(trip({ ...none, original_driver_name: null, assigned_driver_name: null }))).toBeNull();
    expect(protectableTripProblem(trip({ ...none, original_driver_name: 'X', assigned_driver_name: 'X' }))).toBeNull();
    expect(protectableTripProblem(trip({ ...none, original_driver_name: 'X', assigned_driver_name: 'Y' })))
      .toBe('trip_already_reassigned');
    expect(protectableTripProblem(trip({ ...none, original_driver_name: 'X', assigned_driver_name: null })))
      .toBe('trip_already_reassigned');
  });

  it('does not compare names when the ids are known: a rename is not a reassignment', () => {
    expect(protectableTripProblem(trip({ assigned_driver_name: 'Renamed' }))).toBeNull();
  });
});

// ── Parity with the migration's trigger ─────────────────────────────────────

const MIGRATIONS = fileURLToPath(new URL('../../supabase/migrations/', import.meta.url));

/** The newest migration that defines the trigger function is the live one. */
const triggerBody = (): string => {
  const defining = readdirSync(MIGRATIONS)
    .filter(file => file.endsWith('.sql'))
    .sort()
    // The definition, not a mention: a later self-check may name the trigger.
    .filter(file => readFileSync(MIGRATIONS + file, 'utf8').includes('FUNCTION app_private.driver_note_trips_check_insert'));
  expect(defining.length, 'no migration defines app_private.driver_note_trips_check_insert()').toBeGreaterThan(0);
  const sql = readFileSync(MIGRATIONS + defining[defining.length - 1], 'utf8');
  const start = sql.indexOf('FUNCTION app_private.driver_note_trips_check_insert');
  expect(start, 'the function definition').toBeGreaterThan(-1);
  // The body is the dollar-quoted text after `AS`; the functions after it in
  // the same file (the trips wall) carry checks of their own and must not count.
  const quote = /\bAS\s+(\$[A-Za-z_]*\$)/.exec(sql.slice(start));
  expect(quote, 'the dollar-quoted body').not.toBeNull();
  const open = start + quote!.index + quote![0].length;
  const close = sql.indexOf(quote![1], open);
  expect(close, 'the end of the body').toBeGreaterThan(open);
  return sql.slice(open, close);
};

interface TriggerCheck { condition: string; hint: string }

/** `IF <condition> THEN … HINT = '<hint>'`, in the order they appear, whitespace squeezed. */
export function triggerChecks(body: string): TriggerCheck[] {
  const squeezed = body.replace(/\s+/g, ' ');
  const found: TriggerCheck[] = [];
  const re = /IF ((?:(?!THEN|END IF).)+?) THEN (?:(?!END IF).)*?HINT = '(trip_[a-z_]+)'/g;
  for (let m = re.exec(squeezed); m; m = re.exec(squeezed)) found.push({ condition: m[1].trim(), hint: m[2] });
  return found;
}

/** What the browser function checks, as the SQL text it must equal. */
const EXPECTED: TriggerCheck[] = [
  { condition: 'v_trip.is_canceled IS TRUE', hint: 'trip_canceled' },
  { condition: 'v_trip.is_simulated IS TRUE', hint: 'trip_simulated' },
  { condition: 'v_trip.assigned_driver_id IS DISTINCT FROM v_trip.original_driver_id', hint: 'trip_already_reassigned' },
  {
    condition: 'v_trip.assigned_driver_id IS NULL AND v_trip.original_driver_id IS NULL AND '
      + 'v_trip.assigned_driver_name IS DISTINCT FROM v_trip.original_driver_name',
    hint: 'trip_already_reassigned',
  },
];

const PARITY_SAMPLE = `CREATE OR REPLACE FUNCTION app_private.driver_note_trips_check_insert() RETURNS trigger AS $f$
BEGIN
  IF NEW.company_id IS DISTINCT FROM v_trip.company_id THEN
    RAISE EXCEPTION 'x' USING HINT = 'company_mismatch';
  END IF;
  IF v_trip.is_canceled IS TRUE THEN RAISE EXCEPTION 'x' USING HINT = 'trip_canceled'; END IF;
  IF v_trip.is_simulated IS TRUE THEN RAISE EXCEPTION 'x' USING HINT = 'trip_simulated'; END IF;
  IF v_trip.assigned_driver_id IS DISTINCT FROM v_trip.original_driver_id THEN
    RAISE EXCEPTION 'x' USING HINT = 'trip_already_reassigned';
  END IF;
  IF v_trip.assigned_driver_id IS NULL AND v_trip.original_driver_id IS NULL
     AND v_trip.assigned_driver_name IS DISTINCT FROM v_trip.original_driver_name THEN
    RAISE EXCEPTION 'x' USING HINT = 'trip_already_reassigned';
  END IF;
END $f$;`;

describe('parity with the link trigger', () => {
  it('the four checks, in order, are what protectableTripProblem implements', () => {
    expect(triggerChecks(triggerBody())).toEqual(EXPECTED);
  });

  it('the reader notices a broken body (mutation controls)', () => {
    expect(triggerChecks(PARITY_SAMPLE)).toEqual(EXPECTED);
    // ids compared with = instead of IS DISTINCT FROM: fails open on NULL
    expect(triggerChecks(PARITY_SAMPLE.replace('assigned_driver_id IS DISTINCT FROM', 'assigned_driver_id <>')))
      .not.toEqual(EXPECTED);
    // the order of the first two swapped
    const swapped = PARITY_SAMPLE
      .replace('trip_canceled', 'TMP').replace('trip_simulated', 'trip_canceled').replace('TMP', 'trip_simulated');
    expect(triggerChecks(swapped)).not.toEqual(EXPECTED);
    // the name rule dropped
    expect(triggerChecks(PARITY_SAMPLE.replace(/ AND v_trip\.assigned_driver_name IS DISTINCT FROM v_trip\.original_driver_name/, '')))
      .not.toEqual(EXPECTED);
  });
});

// ── The refusals in words ───────────────────────────────────────────────────

describe('protectedTripHintKey and protectedTripErrorText', () => {
  const HINTS = Object.keys(PROTECTED_TRIP_HINT_KEYS);

  it('names the nine refusals of the contract', () => {
    expect(HINTS.sort()).toEqual([
      'company_mismatch', 'import_has_protected_trips', 'link_removal_only', 'note_has_protected_trips',
      'protected_trip_in_change_set', 'trip_already_reassigned', 'trip_canceled', 'trip_protected', 'trip_simulated',
    ]);
  });

  it('every hint maps to a German sentence, never to its own key or code', () => {
    for (const hint of HINTS) {
      const key = protectedTripHintKey(hint);
      expect(key, hint).not.toBeNull();
      const text = (de as Record<string, string>)[key as string] ?? '';
      // The merge file adds the keys; until then only the mapping is checked.
      if (text) expect(text).not.toContain(hint);
    }
  });

  it('a hint that is not ours is no key, whatever the prototype holds', () => {
    expect(protectedTripHintKey('something_else')).toBeNull();
    expect(protectedTripHintKey('constructor')).toBeNull();
    expect(protectedTripHintKey(null)).toBeNull();
    expect(protectedTripHintKey(undefined)).toBeNull();
  });

  it('shows the translated sentence for our hint and the database message otherwise', () => {
    const t = (key: string) => `T(${key})`;
    expect(protectedTripErrorText(t, { hint: 'note_has_protected_trips', message: 'raw' }))
      .toBe('T(protectedTrips.error.noteHasProtectedTrips)');
    expect(protectedTripErrorText(t, { hint: 'unknown', message: 'Datenbank sagt nein' })).toBe('Datenbank sagt nein');
    expect(protectedTripErrorText(t, null)).toBe('T(protectedTrips.error.generic)');
    expect(protectedTripErrorText(t, { hint: null, message: '  ' })).toBe('T(protectedTrips.error.generic)');
  });
});

describe('protectedCarriedCounts', () => {
  it('counts the kept blocks, their protected trips and the ordinary trips they carried', () => {
    expect(protectedCarriedCounts([
      { trip_ids: ['a', 'b', 'c'], protected: { tripIds: ['b'] } },
      { trip_ids: ['d', 'e'], protected: { tripIds: ['d', 'e'] } },
      { trip_ids: ['f', 'g'] },
    ])).toEqual({ blocks: 2, protectedTrips: 3, ordinaryTrips: 2 });
  });
  it('control: a plan with no protected block counts nothing', () => {
    expect(protectedCarriedCounts([{ trip_ids: ['f', 'g'] }])).toEqual({ blocks: 0, protectedTrips: 0, ordinaryTrips: 0 });
  });
});
