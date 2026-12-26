import { describe, expect, it } from 'vitest';
import {
  ON_DEMAND_PAUSE_MS, onDemandAnswerOf, onDemandPause, runOnDemand,
  type ClaimAnswer, type CompanyResult, type CursorRow, type OnDemandAnswer, type OnDemandPorts,
} from './trip-exports-core.ts';

const NOW = Date.parse('2026-12-26T12:00:00Z');
const ago = (ms: number): string => new Date(NOW - ms).toISOString();
const cursor = (over: Partial<CursorRow> = {}): CursorRow =>
  ({ ledgerUuid: null, lastSeq: 0, lastOkAt: null, lastErrorAt: null, lastError: null, ...over });
const done = (over: Partial<CompanyResult> = {}): CompanyResult =>
  ({ pages: 1, entries: 0, outcomes: {}, stopped: null, ...over });

describe('the pause of the browser door', () => {
  it('is one minute, after a good run and after an error alike', () => {
    expect(ON_DEMAND_PAUSE_MS).toBe(60_000);
  });

  it('asks a company that was never fetched', () => {
    expect(onDemandPause(undefined, NOW)).toBeNull();
    expect(onDemandPause(cursor(), NOW)).toBeNull();
  });

  it('answers recent inside a minute of a good run, and asks from the minute on', () => {
    expect(onDemandPause(cursor({ lastOkAt: ago(59_999) }), NOW)).toEqual({ ok: true, state: 'recent', entries: 0 });
    expect(onDemandPause(cursor({ lastOkAt: ago(60_000) }), NOW)).toBeNull();
    expect(onDemandPause(cursor({ lastOkAt: ago(60_001) }), NOW)).toBeNull();
  });

  it('answers the stored error inside a minute of it, mapped like a fetch, and asks from the minute on', () => {
    const failed = (lastError: CursorRow['lastError'], ms: number) => cursor({ lastErrorAt: ago(ms), lastError });
    expect(onDemandPause(failed('token_rejected', 59_999), NOW)).toEqual({ ok: false, reason: 'token_rejected', entries: 0 });
    expect(onDemandPause(failed('seal_unreadable', 1_000), NOW)).toEqual({ ok: false, reason: 'seal_unreadable', entries: 0 });
    expect(onDemandPause(failed('not_connected', 1_000), NOW)).toEqual({ ok: false, reason: 'not_connected', entries: 0 });
    expect(onDemandPause(failed('partner_unavailable', 1_000), NOW)).toEqual({ ok: false, reason: 'unavailable', entries: 0 });
    expect(onDemandPause(failed('apply_failed', 1_000), NOW)).toEqual({ ok: false, reason: 'unavailable', entries: 0 });
    expect(onDemandPause(failed('token_rejected', 60_000), NOW)).toBeNull();
  });

  it('reads the later of the two: an old error before a later success is a good run', () => {
    const okLater = cursor({ lastErrorAt: ago(50_000), lastError: 'partner_unavailable', lastOkAt: ago(10_000) });
    expect(onDemandPause(okLater, NOW)).toEqual({ ok: true, state: 'recent', entries: 0 });
    const errorLater = cursor({ lastOkAt: ago(50_000), lastErrorAt: ago(10_000), lastError: 'partner_unavailable' });
    expect(onDemandPause(errorLater, NOW)).toEqual({ ok: false, reason: 'unavailable', entries: 0 });
    // An error two hours old beside a good run ten seconds old: the good run decides.
    expect(onDemandPause(cursor({ lastErrorAt: ago(7_200_000), lastError: 'token_rejected', lastOkAt: ago(10_000) }), NOW))
      .toEqual({ ok: true, state: 'recent', entries: 0 });
    // Both older than a minute: asked, whatever the error was (the cron's 55 minutes are not this door's).
    expect(onDemandPause(cursor({ lastErrorAt: ago(120_000), lastError: 'partner_unavailable', lastOkAt: ago(7_200_000) }), NOW))
      .toBeNull();
  });

  it('a stamped error without its code reads as a good run, never as a reason it cannot name', () => {
    expect(onDemandPause(cursor({ lastErrorAt: ago(1_000), lastError: null }), NOW)).toEqual({ ok: true, state: 'recent', entries: 0 });
  });
});

describe('what a fetch answers', () => {
  // A Record over the whole union: a new `stopped` value fails the typecheck until it is listed here.
  const expected: Record<NonNullable<CompanyResult['stopped']> | 'null', OnDemandAnswer> = {
    null: { ok: true, state: 'fetched', entries: 3 },
    budget: { ok: true, state: 'fetched', entries: 3 },
    cursor_moved: { ok: true, state: 'busy', entries: 3 },
    not_connected: { ok: false, reason: 'not_connected', entries: 3 },
    company_blocked: { ok: false, reason: 'not_connected', entries: 3 },
    token_rejected: { ok: false, reason: 'token_rejected', entries: 3 },
    seal_unreadable: { ok: false, reason: 'seal_unreadable', entries: 3 },
    partner_forbidden: { ok: false, reason: 'unavailable', entries: 3 },
    route_missing: { ok: false, reason: 'unavailable', entries: 3 },
    cursor_ahead: { ok: false, reason: 'unavailable', entries: 3 },
    partner_refused: { ok: false, reason: 'unavailable', entries: 3 },
    partner_unavailable: { ok: false, reason: 'unavailable', entries: 3 },
    partner_malformed: { ok: false, reason: 'unavailable', entries: 3 },
    apply_failed: { ok: false, reason: 'unavailable', entries: 3 },
  };

  it.each(Object.entries(expected))('stopped %s', (stopped, answer) => {
    expect(onDemandAnswerOf(stopped === 'null' ? null : stopped as CompanyResult['stopped'], 3)).toEqual(answer);
  });

  it('carries nothing but ok, state or reason, and entries', () => {
    for (const answer of Object.values(expected)) {
      expect(Object.keys(answer).sort()).toEqual(answer.ok ? ['entries', 'ok', 'state'] : ['entries', 'ok', 'reason']);
    }
  });
});

interface Script {
  cursors: Array<CursorRow | undefined | Error>;
  claim?: ClaimAnswer | Error;
  result?: CompanyResult | Error;
  mayStart?: boolean;
}

function ports(script: Script) {
  const calls: string[] = [];
  const failures: string[] = [];
  const reads = [...script.cursors];
  const fake: OnDemandPorts = {
    async readCursor() {
      calls.push('read');
      const next = reads.shift();
      if (next instanceof Error) throw next;
      return next;
    },
    async claim() {
      calls.push('claim');
      const answer = script.claim ?? { state: 'claimed', token: 'tok' };
      if (answer instanceof Error) throw answer;
      return answer;
    },
    async runClaimed(token, run) {
      calls.push(`claimed:${token}`);
      try {
        return await run();
      } finally {
        calls.push(`release:${token}`);
      }
    },
    async runCompany(row) {
      calls.push(`run:${row?.lastSeq ?? 'none'}`);
      const result = script.result ?? done();
      if (result instanceof Error) throw result;
      return result;
    },
    mayStartMore: () => script.mayStart ?? true,
    now: () => NOW,
    logFailure(step) { failures.push(step); },
  };
  return { fake, calls, failures };
}

describe('runOnDemand', () => {
  it('asks nobody inside the pause: no claim, no fetch, and no result to log', async () => {
    const { fake, calls } = ports({ cursors: [cursor({ lastOkAt: ago(30_000) })] });
    expect(await runOnDemand(fake)).toEqual({ answer: { ok: true, state: 'recent', entries: 0 }, result: null });
    expect(calls).toEqual(['read']);
  });

  it('answers the stored error inside the pause without asking', async () => {
    const { fake, calls } = ports({ cursors: [cursor({ lastErrorAt: ago(30_000), lastError: 'token_rejected' })] });
    expect((await runOnDemand(fake)).answer).toEqual({ ok: false, reason: 'token_rejected', entries: 0 });
    expect(calls).toEqual(['read']);
  });

  it('answers busy when the worker has no time left to start a fetch', async () => {
    const { fake, calls } = ports({ cursors: [undefined], mayStart: false });
    expect(await runOnDemand(fake)).toEqual({ answer: { ok: true, state: 'busy', entries: 0 }, result: null });
    expect(calls).toEqual(['read']);
  });

  it.each([
    [{ state: 'busy' }, { ok: true, state: 'busy', entries: 0 }],
    [{ state: 'recent' }, { ok: true, state: 'recent', entries: 0 }],
    [{ state: 'not_candidate' }, { ok: false, reason: 'not_connected', entries: 0 }],
    // The claim never gives these without a ring or a waiter token; nothing was fetched, so they read as busy.
    [{ state: 'wait', waiterToken: 'w', retryAfterMs: 1 }, { ok: true, state: 'busy', entries: 0 }],
    [{ state: 'coalesced' }, { ok: true, state: 'busy', entries: 0 }],
    [{ state: 'covered' }, { ok: true, state: 'busy', entries: 0 }],
    [{ state: 'superseded' }, { ok: true, state: 'busy', entries: 0 }],
    [{ state: 'expired' }, { ok: true, state: 'busy', entries: 0 }],
  ] as Array<[ClaimAnswer, OnDemandAnswer]>)('a claim answering %j fetches nothing', async (claim, answer) => {
    const { fake, calls } = ports({ cursors: [undefined], claim });
    expect(await runOnDemand(fake)).toEqual({ answer, result: null });
    expect(calls).toEqual(['read', 'claim']);
  });

  it('reads the cursor again after the claim and fetches from that one', async () => {
    const result = done({ pages: 1, entries: 4 });
    const { fake, calls } = ports({
      cursors: [cursor({ lastSeq: 5, lastOkAt: ago(120_000) }), cursor({ lastSeq: 9, lastOkAt: ago(90_000) })],
      result,
    });
    expect(await runOnDemand(fake)).toEqual({ answer: { ok: true, state: 'fetched', entries: 4 }, result });
    expect(calls).toEqual(['read', 'claim', 'claimed:tok', 'read', 'run:9', 'release:tok']);
  });

  it('a try that ended before the claim pauses the call: nothing is sent and the claim is given back', async () => {
    const { fake, calls } = ports({
      cursors: [cursor({ lastSeq: 5, lastOkAt: ago(120_000) }), cursor({ lastSeq: 9, lastOkAt: ago(2_000) })],
    });
    expect(await runOnDemand(fake)).toEqual({ answer: { ok: true, state: 'recent', entries: 0 }, result: null });
    expect(calls).toEqual(['read', 'claim', 'claimed:tok', 'read', 'release:tok']);
  });

  it('a stored error on the second read answers like the first read would, claim given back', async () => {
    const { fake, calls, failures } = ports({
      cursors: [undefined, cursor({ lastErrorAt: ago(2_000), lastError: 'token_rejected' })],
    });
    expect((await runOnDemand(fake)).answer).toEqual({ ok: false, reason: 'token_rejected', entries: 0 });
    expect(calls).toEqual(['read', 'claim', 'claimed:tok', 'read', 'release:tok']);
    expect(failures).toEqual([]);
  });

  it('answers a refusal with what was applied before it', async () => {
    const result = done({ pages: 1, entries: 200, stopped: 'partner_unavailable' });
    const { fake } = ports({ cursors: [undefined, undefined], result });
    expect(await runOnDemand(fake)).toEqual({ answer: { ok: false, reason: 'unavailable', entries: 200 }, result });
  });

  it.each([
    ['the first cursor read', { cursors: [new Error('rpc')] }, ['read'], 'cursor'],
    ['the claim', { cursors: [undefined], claim: new Error('rpc') }, ['read', 'claim'], 'claim'],
    ['the second cursor read', { cursors: [undefined, new Error('rpc')] },
      ['read', 'claim', 'claimed:tok', 'read', 'release:tok'], 'fetch'],
    ['the fetch', { cursors: [undefined, undefined], result: new Error('no key') },
      ['read', 'claim', 'claimed:tok', 'read', 'run:none', 'release:tok'], 'fetch'],
  ] as Array<[string, Script, string[], string]>)('a throw in %s is caught, logged and answered unavailable', async (_name, script, seen, step) => {
    const { fake, calls, failures } = ports(script);
    expect(await runOnDemand(fake)).toEqual({ answer: { ok: false, reason: 'unavailable', entries: 0 }, result: null });
    expect(calls).toEqual(seen);
    expect(failures).toEqual([step]);
  });
});
