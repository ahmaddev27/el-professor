import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FAHRTENBUCH_ORIGINAL_COLUMNS } from './fahrtenbuchExport';
import { STATUS_WORD } from './simulatedRides/bookLeaf';
import { tripDay, KNOWN_TRIP_STATUSES, TRIP_STATUS_MAX_CODEPOINTS, isStorableTripStatus } from '../../supabase/functions/_shared/uber-trips-core';

// The pull writes the importer's own 18 columns plus eight uber_* keys into
// raw_data_json, in SQL. This reads the migration and holds that construction
// to the importer's list, so the two cannot part silently.
const MIGRATION = readFileSync(
  fileURLToPath(new URL('../../supabase/migrations/20261209100000_uber_trips_pull.sql', import.meta.url)),
  'utf8',
);

// The raw record and the status rule are restated by later migrations, so they
// are read from the newest migration that defines them; the first file stays
// the one for everything it alone defines (the import, the dispatch-day rule).
const MIGRATIONS_DIR = fileURLToPath(new URL('../../supabase/migrations/', import.meta.url));
function newestDefining(needle: string): { file: string; text: string } {
  const hits = readdirSync(MIGRATIONS_DIR).filter(f => f.endsWith('.sql'))
    .filter(f => readFileSync(join(MIGRATIONS_DIR, f), 'utf8').includes(needle)).sort();
  if (hits.length === 0) throw new Error(`no migration defines ${needle}`);
  const file = hits[hits.length - 1];
  return { file, text: readFileSync(join(MIGRATIONS_DIR, file), 'utf8') };
}
const RAW = newestDefining('FUNCTION app_private.uber_trip_raw');
const VALID = newestDefining('FUNCTION app_private.uber_trip_valid');
const CONTRACT = newestDefining('FUNCTION app_private.uber_trip_contract_valid');
const SUSPECT = newestDefining('FUNCTION app_private.uber_trip_status_suspect');
const APPLY = newestDefining('FUNCTION public.fahrtenbuch_uber_trips_apply');

const EXTRA_KEYS = [
  'uber_trip_uuid', 'uber_driver_uuid', 'uber_vehicle_uuid', 'uber_service_type',
  'uber_trip_status', 'uber_product_type', 'uber_rider_total', 'uber_payment_method',
];

function between(text: string, start: string, end: string): string {
  const a = text.indexOf(start);
  const b = text.indexOf(end, a);
  expect(a, `missing ${start}`).toBeGreaterThan(-1);
  expect(b, `missing ${end}`).toBeGreaterThan(a);
  return text.slice(a, b);
}

const rawBody = (text: string) =>
  between(text, 'FUNCTION app_private.uber_trip_raw', 'REVOKE ALL ON FUNCTION app_private.uber_trip_raw');
const importBody = (text: string) =>
  between(text, 'FUNCTION app_private.uber_trip_import_for', 'REVOKE ALL ON FUNCTION app_private.uber_trip_day');

const dayRule = (text: string) =>
  between(text, 'FUNCTION app_private.uber_trip_day', 'FUNCTION app_private.uber_trip_valid');

function missingKeys(text: string): string[] {
  const body = rawBody(text);
  return [...FAHRTENBUCH_ORIGINAL_COLUMNS, ...EXTRA_KEYS].filter(k => !body.includes(`'${k}'`));
}

// The status word of the raw record is the word of Uber's own file, the one the
// simulated book writes too (STATUS_WORD, 20261227180000): abgeschlossen for
// completed, storniert for the rest. A status without a rule never reaches the
// record (the writer holds the day first), so the source's own text is never
// copied into it.
function statusWordProblems(body: string): string[] {
  const problems: string[] = [];
  if (!body.includes(`THEN '${STATUS_WORD.completed}'`)) problems.push(`no ${STATUS_WORD.completed}`);
  if (/ELSE t ->> 'status'/.test(body)) problems.push('an unruled status is copied verbatim');
  if (!body.includes(`ELSE '${STATUS_WORD.cancelled}'`)) problems.push(`the other branch is not ${STATUS_WORD.cancelled}`);
  if (/'Abgeschlossen'|'Storniert'/.test(body)) problems.push('a word of its own instead of Uber\'s');
  return problems;
}

// The other cells Uber's file writes in its own form (20261227180000): the
// payment words, the fare and the distance as numbers, the clock times with
// milliseconds, and no product in Fahrzeugtyp (the writer fills the car's type).
const WALL_COLUMNS: Record<string, string> = {
  'Datum/Uhrzeit Auftragseingang': 'ordered_at', 'Uhrzeit der Auftragsuebermittlung': 'dispatched_at',
  'Uhrzeit des Fahrtbeginns': 'started_at', 'Uhrzeit des Fahrtendes': 'arrived_at',
};
function uberFormProblems(body: string): string[] {
  const norm = body.replace(/\s+/g, ' ');
  const problems: string[] = [];
  if (!norm.includes("= 'cash' THEN 'Bar' ELSE 'App' END")) problems.push('the payment words are not Bar and App');
  if (/'Bargeld'|'Uber App'/.test(norm)) problems.push('a payment word of its own');
  if (!norm.includes("'Fahrpreis', coalesce(to_jsonb(trim_scale((t ->> 'fare_cents')::numeric::bigint / 100.0)), 'null'::jsonb)")) {
    problems.push('the fare is not a JSON number');
  }
  if (!norm.includes("THEN to_jsonb(trim_scale((t ->> 'distance_km')::numeric)) ELSE 'null'::jsonb END")) problems.push('the distance is not a JSON number');
  for (const [column, key] of Object.entries(WALL_COLUMNS)) {
    if (!norm.includes(`'${column}', app_private.uber_trip_wall_millis(t -> '${key}')`)) problems.push(`${column} has no milliseconds`);
  }
  if (!norm.includes("'Fahrzeugtyp', 'null'::jsonb")) problems.push('Fahrzeugtyp is not left to the writer');
  if (!norm.includes("'uber_product_type', t -> 'product_type'")) problems.push('the product is no longer kept');
  return problems;
}

// The writer sets Fahrzeugtyp from the company's own car it found, before the row is written.
function carTypeProblems(apply: string): string[] {
  const lookup = apply.indexOf('IF v_car_n <> 1 THEN v_car := NULL; END IF;');
  const fill = apply.indexOf("v_raw := jsonb_set(v_raw, '{Fahrzeugtyp}',");
  const insert = apply.indexOf('INSERT INTO public.fahrtenbuch_trips');
  const problems: string[] = [];
  if (fill < 0) problems.push('Fahrzeugtyp is not set');
  else if (!(lookup >= 0 && lookup < fill && fill < insert)) problems.push('Fahrzeugtyp is not set between the car lookup and the insert');
  if (!apply.includes("coalesce((SELECT to_jsonb(c.fahrzeugtyp) FROM public.cars c WHERE c.id = v_car), 'null'::jsonb)")) {
    problems.push('Fahrzeugtyp is not the found car\'s type, else null');
  }
  return problems;
}

// The writer's status length rule against the shared constant.
function statusLimitProblems(validBody: string): string[] {
  return validBody.includes(`char_length(t ->> 'status') > ${TRIP_STATUS_MAX_CODEPOINTS}`)
    ? [] : ['the status length limit is not the shared constant'];
}

// The suspect rule is exactly two traces, each a pairing: both clock times, or
// a fare and a distance above zero. Operands are read as the migration writes
// them, through t ->> 'key' with an optional coalesce and cast.
function suspectProblems(body: string): string[] {
  const norm = body.replace(/\s+/g, ' ');
  const times = /\(t ->> 'started_at'\) IS NOT NULL AND \(t ->> 'arrived_at'\) IS NOT NULL/;
  const money = /coalesce\(\(t ->> 'fare_cents'\)::numeric, 0\) > 0 AND coalesce\(\(t ->> 'distance_km'\)::numeric, 0\) > 0/;
  const problems: string[] = [];
  if (!times.test(norm)) problems.push('the clock-time trace is not started_at AND arrived_at');
  if (!money.test(norm)) problems.push('the money trace is not fare_cents > 0 AND distance_km > 0');
  if (!/IS NOT NULL\) OR \(?\s*coalesce|IS NOT NULL\) OR coalesce/.test(norm)) problems.push('the two traces are not alternatives');
  if (/rider_total_cents|payment_method|plate/.test(norm)) problems.push('a non-trace operand is read');
  return problems;
}

function headerList(text: string): string[] {
  const body = importBody(text);
  const list = between(body, "jsonb_build_array('Datum/Uhrzeit", "'uber_pull')");
  return [...list.matchAll(/'([^']+)'/g)].map(m => m[1]);
}

describe('the Uber trips pull raw record', () => {
  it('names every importer column and the eight uber keys', () => {
    expect(missingKeys(RAW.text)).toEqual([]);
  });

  it('stores the importer\'s 18 headers, in order, as the import\'s source columns', () => {
    expect(headerList(MIGRATION)).toEqual(FAHRTENBUCH_ORIGINAL_COLUMNS);
  });

  it('takes "today" from Berlin\'s operating day, starting at 04:00', () => {
    expect(MIGRATION).toContain("((now() AT TIME ZONE 'Europe/Berlin') - interval '4 hours')::date");
  });

  it('dates a trip by one rule: the dispatch, else the order, and nothing else', () => {
    expect(dayRule(MIGRATION)).toContain('coalesce(p_dispatched_at, p_ordered_at)');
    expect(dayRule(MIGRATION)).toContain('app_private.uber_trip_wall_ok(v_text)');
    expect(dayRule(MIGRATION)).not.toMatch(/p_status|p_started_at/);
    const uses = MIGRATION.match(/app_private\.uber_trip_day\(/g) ?? [];
    expect(uses.length).toBeGreaterThanOrEqual(5);
  });

  it('the edge job partitions by the same rule as the writer', () => {
    // dispatched 23:55, started 00:05: the dispatch day, as Uber's own label
    expect(tripDay({ dispatched_at: '2026-03-28 23:55:00', ordered_at: '2026-03-28 23:54:00' })).toBe('2026-03-28');
    // ordered before midnight, dispatched after: the dispatch day
    expect(tripDay({ dispatched_at: '2026-03-29 00:01:00', ordered_at: '2026-03-28 23:58:00' })).toBe('2026-03-29');
    // cancelled before dispatch: the order day
    expect(tripDay({ dispatched_at: null, ordered_at: '2026-03-28 23:58:00' })).toBe('2026-03-28');
  });

  it('control: a copy dating by the start is caught', () => {
    const broken = MIGRATION.replace('coalesce(p_dispatched_at, p_ordered_at)', 'coalesce(p_started_at, p_ordered_at)');
    expect(broken).not.toBe(MIGRATION);
    expect(dayRule(broken)).not.toContain('coalesce(p_dispatched_at, p_ordered_at)');
    expect(dayRule(broken)).toMatch(/p_started_at/);
  });

  it('control: a copy without one key is caught', () => {
    const broken = RAW.text.replace("'Kilometer', CASE", "'Km', CASE");
    expect(broken).not.toBe(RAW.text);
    expect(missingKeys(broken)).toEqual(['Kilometer']);
  });

  it('control: a copy with a header dropped from the import is caught', () => {
    const broken = MIGRATION.replace("'Trinkgeld', 'Kilometer', 'Zahlungsart', 'Abholort'", "'Kilometer', 'Zahlungsart', 'Abholort'");
    expect(headerList(broken)).not.toEqual(FAHRTENBUCH_ORIGINAL_COLUMNS);
  });

  it('Fahrtstatus is abgeschlossen or storniert, the book\'s own words, and never the source text', () => {
    const body = rawBody(RAW.text);
    expect(statusWordProblems(body)).toEqual([]);
    const keys = [...body.matchAll(/^\s+'([^']+)',/gm)].map(m => m[1]);
    expect(new Set([...FAHRTENBUCH_ORIGINAL_COLUMNS, ...EXTRA_KEYS].filter(k => !keys.includes(k)))).toEqual(new Set());
  });

  it('control: a copy that copies an unruled status verbatim is caught', () => {
    const body = rawBody(RAW.text);
    const broken = body.replace(`ELSE '${STATUS_WORD.cancelled}'`, "ELSE t ->> 'status'");
    expect(broken).not.toBe(body);
    expect(statusWordProblems(broken)).toContain('an unruled status is copied verbatim');
    expect(statusWordProblems(broken)).toContain('the other branch is not storniert');
  });

  it('control: a copy with the old capitalised words is caught', () => {
    const body = rawBody(RAW.text);
    const broken = body.replace(`THEN '${STATUS_WORD.completed}'`, "THEN 'Abgeschlossen'");
    expect(broken).not.toBe(body);
    expect(statusWordProblems(broken)).toEqual(['no abgeschlossen', 'a word of its own instead of Uber\'s']);
  });

  it('writes Bar and App, the fare and the distance as numbers, the times with milliseconds, no product as the type', () => {
    expect(uberFormProblems(rawBody(RAW.text))).toEqual([]);
  });

  it('control: each old form of a cell is caught', () => {
    const body = rawBody(RAW.text);
    const mutate = (from: string, to: string) => {
      const out = body.replace(from, to);
      expect(out, from).not.toBe(body);
      return uberFormProblems(out);
    };
    expect(mutate("THEN 'Bar' ELSE 'App' END", "THEN 'Bargeld' ELSE 'Uber App' END")).toEqual(
      ['the payment words are not Bar and App', 'a payment word of its own']);
    expect(mutate("to_jsonb(trim_scale((t ->> 'fare_cents')::numeric::bigint / 100.0))",
      "to_jsonb(app_private.uber_trip_cents_text((t ->> 'fare_cents')::numeric::bigint))")).toEqual(['the fare is not a JSON number']);
    expect(mutate("to_jsonb(trim_scale((t ->> 'distance_km')::numeric))", "to_jsonb(t ->> 'distance_km')")).toEqual(['the distance is not a JSON number']);
    expect(mutate("app_private.uber_trip_wall_millis(t -> 'started_at')", "t -> 'started_at'")).toEqual(['Uhrzeit des Fahrtbeginns has no milliseconds']);
    expect(mutate("'Fahrzeugtyp', 'null'::jsonb", "'Fahrzeugtyp', t -> 'product_type'")).toEqual(['Fahrzeugtyp is not left to the writer']);
  });

  it('the writer gives Fahrzeugtyp the type of the company\'s own car of the plate, else null', () => {
    expect(carTypeProblems(APPLY.text.slice(APPLY.text.indexOf('FUNCTION public.fahrtenbuch_uber_trips_apply')))).toEqual([]);
  });

  it('control: a writer that sets the type before the car is found, or from the product, is caught', () => {
    const apply = APPLY.text.slice(APPLY.text.indexOf('FUNCTION public.fahrtenbuch_uber_trips_apply'));
    const fill = apply.slice(apply.indexOf('        -- Uber\'s file names the car\'s model'), apply.indexOf('        v_price :='));
    const early = apply.replace(fill, '').replace('        v_completed := ', `${fill}        v_completed := `);
    expect(early).not.toBe(apply);
    expect(carTypeProblems(early)).toEqual(['Fahrzeugtyp is not set between the car lookup and the insert']);
    const product = apply.replace('(SELECT to_jsonb(c.fahrzeugtyp) FROM public.cars c WHERE c.id = v_car)', "(v_t -> 'product_type')");
    expect(product).not.toBe(apply);
    expect(carTypeProblems(product)).toEqual(['Fahrzeugtyp is not the found car\'s type, else null']);
  });
});

describe('the status rule: the writer and the edge job agree', () => {
  const contractBody = between(CONTRACT.text, 'FUNCTION app_private.uber_trip_contract_valid', 'FUNCTION app_private.uber_trip_valid');
  const validBody = between(VALID.text, 'FUNCTION app_private.uber_trip_valid', 'REVOKE ALL ON FUNCTION app_private.uber_trip_valid');

  it('is read from the newest migration that defines each function', () => {
    expect(VALID.file).toBe('20261222120000_uber_trips_rule_failed_statuses.sql');
    expect(CONTRACT.file).toBe('20261209120000_uber_trips_status_vocabulary.sql');
    expect(RAW.file).toBe('20261227180000_reidey_trip_raw_uber_words.sql');
    expect(APPLY.file).toBe('20261227180000_reidey_trip_raw_uber_words.sql');
    expect(SUSPECT.file).toBe('20261209110000_uber_trips_status_tolerant.sql');
  });

  it('the writer takes a string that is not blank and has at most 64 code points', () => {
    expect(contractBody).toContain("!~ '[^ \\t\\n\\r\\f\\v]'");
    expect(statusLimitProblems(contractBody)).toEqual([]);
    expect(contractBody).not.toMatch(/status'\) (NOT )?IN/);
    expect(isStorableTripStatus('x'.repeat(TRIP_STATUS_MAX_CODEPOINTS))).toBe(true);
    expect(isStorableTripStatus('x'.repeat(TRIP_STATUS_MAX_CODEPOINTS + 1))).toBe(false);
  });

  it('the vocabulary is exactly the six ruled words, on top of the contract', () => {
    expect(validBody).toContain('app_private.uber_trip_contract_valid(t)');
    expect(validBody).toContain("IN ('completed', 'rider_cancelled', 'driver_cancelled', 'delivery_failed', 'failed', 'fare_split')");
    // Read the IN-list itself, so a word without an underscore (failed) is not dropped.
    const inList = between(validBody, "IN (", ')');
    expect([...inList.matchAll(/'([a-z_]+)'/g)].map((m) => m[1])).toEqual([...KNOWN_TRIP_STATUSES]);
    expect(KNOWN_TRIP_STATUSES).toEqual(['completed', 'rider_cancelled', 'driver_cancelled', 'delivery_failed', 'failed', 'fare_split']);
  });

  it('control: a vocabulary with a seventh word, or none, is caught', () => {
    const more = validBody.replace("'fare_split')", "'fare_split', 'refunded')");
    expect(more).not.toBe(validBody);
    expect(more).not.toContain("IN ('completed', 'rider_cancelled', 'driver_cancelled', 'delivery_failed', 'failed', 'fare_split')");
    const none = validBody.replace('app_private.uber_trip_contract_valid(t)', 'true');
    expect(none).not.toContain('app_private.uber_trip_contract_valid(t)');
  });

  it('the apply reads completed and the two named cancellations by name', () => {
    const apply = APPLY.text.slice(APPLY.text.indexOf('FUNCTION public.fahrtenbuch_uber_trips_apply'));
    expect(apply).toContain("v_t ->> 'status' IN ('rider_cancelled', 'driver_cancelled')");
    expect(apply).toContain("v_t ->> 'status' = 'completed'");
    // is_canceled follows NOT completed, so a newly-ruled cancellation stores consistently.
    expect(apply).toContain("v_raw ->> 'Fahrtstatus', NOT v_completed, v_row.idx::integer");
  });

  const suspectBody = between(SUSPECT.text, 'FUNCTION app_private.uber_trip_status_suspect', 'REVOKE ALL ON FUNCTION app_private.uber_trip_status_suspect');

  it('the suspect rule is two traces: both times, or a fare and a distance, and nothing else', () => {
    expect(suspectProblems(suspectBody)).toEqual([]);
  });

  it('control: the suspect checker rejects each mutated copy of the rule', () => {
    const mutate = (from: string | RegExp, to: string) => {
      const out = suspectBody.replace(from, to);
      expect(out).not.toBe(suspectBody);
      return suspectProblems(out);
    };
    expect(mutate(" AND (t ->> 'arrived_at') IS NOT NULL", '')).not.toEqual([]);
    expect(mutate("(t ->> 'arrived_at') IS NOT NULL", "(t ->> 'fare_cents') IS NOT NULL")).not.toEqual([]);
    expect(mutate("(t ->> 'distance_km')::numeric, 0) > 0", "(t ->> 'distance_km')::numeric, 0) >= 0")).not.toEqual([]);
    expect(mutate("coalesce((t ->> 'fare_cents')::numeric, 0) > 0\n        AND", "(t ->> 'started_at') IS NOT NULL AND")).not.toEqual([]);
    expect(mutate("'distance_km'", "'rider_total_cents'")).not.toEqual([]);
  });

  it('control: a copy with the 64 raised is caught', () => {
    const broken = contractBody.replace('> 64', '> 65');
    expect(broken).not.toBe(contractBody);
    expect(statusLimitProblems(broken)).not.toEqual([]);
  });
});
