import { describe, expect, it } from 'vitest';
import { askReideyForTrips, tripExportsOutcomeOf } from './tripExportsFetch';

/** A Response stand-in as supabase-js hands it over on a non-2xx answer. */
const httpError = (status: number, body: unknown = { ok: false, reason: 'not_authorized' }) => ({
  name: 'FunctionsHttpError',
  context: { status, clone: () => ({ json: async () => body }), json: async () => body },
});

const client = (reply: () => Promise<{ data: unknown; error: unknown }>) => {
  const asked: { name: string; options: unknown }[] = [];
  return {
    asked,
    client: { functions: { invoke: (name: string, options?: unknown) => { asked.push({ name, options }); return reply(); } } },
  };
};

describe('tripExportsOutcomeOf', () => {
  it('reads every answer the function gives', () => {
    for (const state of ['fetched', 'recent', 'busy'] as const) {
      expect(tripExportsOutcomeOf({ ok: true, state, entries: 3 }, null)).toEqual({ state, entries: 3 });
    }
    for (const reason of ['not_connected', 'token_rejected', 'seal_unreadable', 'unavailable'] as const) {
      expect(tripExportsOutcomeOf({ ok: false, reason, entries: 2 }, null)).toEqual({ state: reason, entries: 2 });
    }
  });

  it('reads anything else as unavailable, with no entries', () => {
    for (const data of [null, [], 'x', { ok: true }, { ok: true, state: 'other' }, { ok: false, reason: 'not_authorized' },
      { ok: 'true', state: 'fetched' }]) {
      expect(tripExportsOutcomeOf(data, null)).toEqual({ state: 'unavailable', entries: 0 });
    }
  });

  it('counts entries only as a whole number of zero or more', () => {
    for (const entries of [-1, 1.5, '4', null, undefined, Number.NaN, 2 ** 60]) {
      expect(tripExportsOutcomeOf({ ok: true, state: 'fetched', entries }, null)).toEqual({ state: 'fetched', entries: 0 });
    }
  });

  it('reads a 401 or a 403 as refused, any other failure as unavailable', () => {
    expect(tripExportsOutcomeOf(null, httpError(401))).toEqual({ state: 'refused', entries: 0 });
    expect(tripExportsOutcomeOf(null, httpError(403))).toEqual({ state: 'refused', entries: 0 });
    // A 404 (no FUNCTION_ENV entry), a 405, a 5xx and a network failure carry no answer.
    for (const error of [httpError(404), httpError(405), httpError(502, { ok: true, state: 'fetched', entries: 9 }),
      { name: 'FunctionsFetchError', context: new Error('offline') }, new Error('x')]) {
      expect(tripExportsOutcomeOf({ ok: true, state: 'fetched', entries: 1 }, error)).toEqual({ state: 'unavailable', entries: 0 });
    }
  });
});

describe('askReideyForTrips', () => {
  it('asks the function by name, with POST and no body', async () => {
    const fake = client(async () => ({ data: { ok: true, state: 'fetched', entries: 1 }, error: null }));
    expect(await askReideyForTrips(fake.client)).toEqual({ state: 'fetched', entries: 1 });
    expect(fake.asked).toEqual([{ name: 'trip-exports-fetch', options: { method: 'POST' } }]);
  });

  it('never throws: a call that rejects is unavailable', async () => {
    const fake = client(async () => { throw new Error('boom'); });
    expect(await askReideyForTrips(fake.client)).toEqual({ state: 'unavailable', entries: 0 });
  });

  it('never throws: a client without functions, like the design harness stand-in, is unavailable', async () => {
    expect(await askReideyForTrips({} as never)).toEqual({ state: 'unavailable', entries: 0 });
  });
});
