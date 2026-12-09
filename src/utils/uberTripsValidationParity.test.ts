/**
 * One rule, two readers. The edge job refuses a trips body with tripProblem
 * (supabase/functions/_shared/uber-trips-core.ts) before it calls the writer,
 * and the writer refuses it again with app_private.uber_trip_valid. A trip the
 * job passes and the writer refuses fails the company's whole call with 22023,
 * every morning, on the same body. So both are held to one list of cases, kept
 * once, in the RLS kit: the kit runs every row through the SQL function, and
 * this file reads the same rows out of the kit and runs them through the
 * TypeScript one, expecting the same answer and, for a refusal, the rule the
 * row names.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { TRIP_CHECKS, tripProblem, TRIP_VOCABULARY_CHECKS, type TripCheck } from '../../supabase/functions/_shared/uber-trips-core';

const KIT = readFileSync(fileURLToPath(new URL('../../tests/rls/uber-trips-pull.sql', import.meta.url)), 'utf8');

const BEGIN_MARK = '-- uber trip fixtures: begin';
const END_MARK = '-- uber trip fixtures: end';
/** The lines of the block that hold no fixture: the SQL around the VALUES list. */
const STRUCTURE = new Set(['BEGIN', 'FOR f IN SELECT * FROM (VALUES', ') AS x(rule, accept, patch, drop_key)']);
const BASE_LINE = /^v_base constant jsonb := '([^']*)';$/;
const ROW_LINE = /^\('(trip_[a-z_]+)', (true|false), '([^']*)', (?:NULL|'([a-z_]+)')\),?$/;

interface Fixture {
  readonly rule: string;
  readonly accept: boolean;
  readonly patch: unknown;
  readonly drop: string | null;
  readonly line: string;
}

interface FixtureBlock {
  readonly base: Record<string, unknown>;
  readonly fixtures: readonly Fixture[];
}

function blockOf(text: string): string[] {
  const start = text.indexOf(BEGIN_MARK);
  const end = text.indexOf(END_MARK);
  if (start < 0 || end < start) throw new Error('fixture markers not found');
  return text.slice(start + BEGIN_MARK.length, end).split('\n').map((l) => l.trim()).filter((l) => l !== '');
}

/** Reads the block strictly: a line that is neither structure, the base nor a row fails. */
function readBlock(text: string): FixtureBlock {
  let base: Record<string, unknown> | null = null;
  const fixtures: Fixture[] = [];
  for (const line of blockOf(text)) {
    if (STRUCTURE.has(line)) continue;
    const b = BASE_LINE.exec(line);
    if (b) { base = JSON.parse(b[1]) as Record<string, unknown>; continue; }
    const r = ROW_LINE.exec(line);
    if (!r) throw new Error(`unreadable fixture line: ${line}`);
    fixtures.push({ rule: r[1], accept: r[2] === 'true', patch: JSON.parse(r[3]), drop: r[4] ?? null, line });
  }
  if (base === null) throw new Error('no base trip in the fixture block');
  return { base, fixtures };
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** The trip a row stands for, built as the kit builds it: `(base || patch) - drop`, or the patch itself. */
function tripOf(base: Record<string, unknown>, f: Fixture): unknown {
  if (!isObject(f.patch)) return f.patch;
  const trip: Record<string, unknown> = { ...base, ...f.patch };
  if (f.drop !== null) delete trip[f.drop];
  return trip;
}

/**
 * How a row's answer differs from what the row expects, or null when it
 * agrees: an accepted row must draw no problem, a refused row exactly its rule.
 */
function mismatch(base: Record<string, unknown>, f: Fixture): string | null {
  const trip = tripOf(base, f);
  // The writer's own order: the contract first, then the vocabulary.
  const problem = tripProblem(trip, ALL_CHECKS);
  if (f.accept) return problem === null ? null : `expected accepted, refused as ${problem}`;
  return problem === f.rule ? null : `expected ${f.rule}, got ${problem ?? 'accepted'}`;
}

const { base, fixtures } = readBlock(KIT);
const ALL_CHECKS: readonly TripCheck[] = [...TRIP_CHECKS, ...TRIP_VOCABULARY_CHECKS];
const CODES = TRIP_CHECKS.map(([code]) => code);
const refusedBy = (rule: string) => fixtures.filter((f) => f.rule === rule && !f.accept);
const without = (code: string): readonly TripCheck[] => TRIP_CHECKS.filter(([c]) => c !== code);

describe('the trip contract: the kit fixtures through tripProblem', () => {
  it('reads a list that covers every rule, with the base trip accepted', () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(80);
    expect(tripProblem(base)).toBeNull();
    for (const f of fixtures) expect(['trip_shape', 'trip_status_word', ...CODES], f.line).toContain(f.rule);
    for (const code of ['trip_shape', 'trip_status_word', ...CODES]) expect(refusedBy(code).length, code).toBeGreaterThan(0);
  });

  it.each(fixtures.map((f) => [f.line, f] as const))('%s', (_line, f) => {
    expect(mismatch(base, f)).toBeNull();
  });

  it('the distance rule meets the six cases the brief names', () => {
    const lines = fixtures.filter((f) => f.rule === 'trip_distance').map((f) => f.line);
    for (const v of ['-0', '1e-7', '1234567', '12.1234567', '0', '12.5']) {
      expect(lines.some((l) => l.includes(`"distance_km": ${v}}`)), v).toBe(true);
    }
  });
});

describe('mutation controls', () => {
  // Each rule switched off alone: at least one row it refuses is then accepted,
  // so the row is refused by that rule and no other, and the list would see the
  // rule go missing from either reader.
  it.each(CODES)('without %s, a row it refuses is accepted', (code) => {
    const reduced = without(code);
    const answers = refusedBy(code).map((f) => tripProblem(tripOf(base, f), reduced));
    expect(answers).toContain(null);
    expect(answers).not.toContain(code);
  });

  it('without the vocabulary rule, the rows it refuses are accepted', () => {
    const rows = refusedBy('trip_status_word');
    expect(rows.length).toBeGreaterThanOrEqual(10);
    expect(rows.map((f) => tripProblem(tripOf(base, f)))).toEqual(rows.map(() => null));
    expect(rows.map((f) => tripProblem(tripOf(base, f), ALL_CHECKS))).toEqual(rows.map(() => 'trip_status_word'));
    expect(tripProblem({ ...base, status: 'refunded' }, TRIP_CHECKS)).toBeNull();
  });

  it('a line the reader does not know fails the read', () => {
    const broken = KIT.replace(BEGIN_MARK, `${BEGIN_MARK}\n    ('trip_text', maybe, '{}', NULL),`);
    expect(broken).not.toBe(KIT);
    expect(() => readBlock(broken)).toThrow(/unreadable fixture line/);
  });

  // The comparison the per-row test runs, on rows whose expectation is wrong:
  // a refused row read as accepted, an accepted row read as refused, and a
  // refused row naming another rule. Each must be reported.
  it('a row whose expectation is turned round fails', () => {
    const refused = fixtures.find((f) => f.rule === 'trip_distance' && f.line.includes('12.1234567'));
    const accepted = fixtures.find((f) => f.rule === 'trip_distance' && f.accept);
    expect(refused?.accept).toBe(false);
    expect(accepted).toBeDefined();
    expect(mismatch(base, refused!)).toBeNull();
    expect(mismatch(base, accepted!)).toBeNull();
    expect(mismatch(base, { ...refused!, accept: true })).not.toBeNull();
    expect(mismatch(base, { ...accepted!, accept: false })).not.toBeNull();
    expect(mismatch(base, { ...refused!, rule: 'trip_text' })).not.toBeNull();
  });
});
