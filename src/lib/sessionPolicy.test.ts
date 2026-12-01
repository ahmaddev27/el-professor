import { describe, expect, it } from 'vitest';
import {
  FRESH_SIGN_IN_MS,
  MAX_CHECK_INTERVAL_MS,
  MIN_CHECK_INTERVAL_MS,
  REMEMBER_ME_MS,
  SESSION_IDLE_TIMEOUT_MS,
  decideSession,
  nextCheckDelay,
  parseSignedInAt,
  parseStoredMs,
  type SessionClock,
} from './sessionPolicy';

/**
 * The session rule, one branch at a time.
 *
 * Every case varies one input against a clock that would decide the other way,
 * and each `control:` beside it changes exactly that input back, so a branch
 * that stopped reading its input fails here rather than passing on the default.
 *
 * The rule has no input for the kind of account: every account follows the
 * box, a platform account included (owner, 01.12.2026). That is pinned where
 * the kind exists, the profile, in `AuthContext.sessionPolicy.render.test.ts`.
 */

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 1, 12, 0, 0);

/** Signed in three hours ago, so the fresh allowance never decides by accident. */
function clock(overrides: Partial<SessionClock> = {}): SessionClock {
  return {
    now: NOW,
    lastActivity: NOW,
    rememberUntil: null,
    signedInAt: NOW - 3 * HOUR,
    ...overrides,
  };
}

/** A remembered session as a sign-in `ago` before now leaves it. */
const rememberedSince = (ago: number) => NOW - ago + REMEMBER_ME_MS;

describe('the constants', () => {
  it('names the windows the owner chose: an hour without the box, a month with it', () => {
    expect(SESSION_IDLE_TIMEOUT_MS).toBe(60 * MIN);
    expect(REMEMBER_ME_MS).toBe(30 * DAY);
    expect(FRESH_SIGN_IN_MS).toBe(5 * MIN);
  });
});

describe('a remembered session', () => {
  it('is kept inside the 30 days although nobody touched it for two hours', () => {
    const remembered = clock({ rememberUntil: rememberedSince(10 * DAY), lastActivity: NOW - 2 * HOUR });
    expect(decideSession(remembered)).toEqual({ decision: 'keep', reason: 'remembered' });
    // control: the same clock without the remembered end is the idle rule, and ends.
    expect(decideSession({ ...remembered, rememberUntil: null })).toEqual({ decision: 'end', reason: 'idle' });
  });

  it('ends past the 30 days, however recent the last activity', () => {
    const lapsed = clock({ rememberUntil: rememberedSince(30 * DAY + MIN), lastActivity: NOW - 1000 });
    expect(decideSession(lapsed)).toEqual({ decision: 'end', reason: 'remember_expired' });
    // control: one minute short of the 30 days it is still kept.
    expect(decideSession({ ...lapsed, rememberUntil: rememberedSince(30 * DAY - MIN) }).decision).toBe('keep');
  });

  it('ends at the moment itself, not a moment later', () => {
    expect(decideSession(clock({ rememberUntil: NOW })).reason).toBe('remember_expired');
    // control: a millisecond before the end it is kept.
    expect(decideSession(clock({ rememberUntil: NOW + 1 })).reason).toBe('remembered');
  });

  it('is not extended by a fresh sign-in time: the end is the end', () => {
    // A token refresh never moves last_sign_in_at, but even a fresh one must not
    // outrank the cap.
    const lapsed = clock({ rememberUntil: NOW - 1, signedInAt: NOW - MIN });
    expect(decideSession(lapsed).reason).toBe('remember_expired');
    // control: the same fresh sign-in on a session that is not remembered is kept.
    expect(decideSession({ ...lapsed, rememberUntil: null }).reason).toBe('fresh_sign_in');
  });

  it('ignores an end further away than any sign-in made now could write', () => {
    const forged = clock({ rememberUntil: NOW + REMEMBER_ME_MS + MIN, lastActivity: NOW - 2 * HOUR });
    expect(decideSession(forged)).toEqual({ decision: 'end', reason: 'idle' });
    // control: exactly 30 days ahead is what a sign-in this instant writes, and is honoured.
    expect(decideSession({ ...forged, rememberUntil: NOW + REMEMBER_ME_MS }).reason).toBe('remembered');
  });

  it('ignores a value that is not a number', () => {
    expect(decideSession(clock({ rememberUntil: Number.NaN, lastActivity: NOW - 2 * HOUR })).reason).toBe('idle');
    // control: a finite one inside the window is honoured.
    expect(decideSession(clock({ rememberUntil: NOW + DAY, lastActivity: NOW - 2 * HOUR })).reason).toBe('remembered');
  });
});

describe('a clock that stepped back', () => {
  it('falls to the idle rule when the browser clock is set back past the sign-in: fail-safe, not tolerated', () => {
    // Signed in 40 days "ago" by the stepped clock's reading: the stored end is
    // now + 70 days, further than a sign-in made now could write, so it is not
    // honoured and the 60-minute rule applies.
    const signedIn = NOW;
    const steppedBack = NOW - 40 * 24 * 60 * 60 * 1000;
    const clock = { now: steppedBack, lastActivity: steppedBack - 2 * 60 * 60 * 1000, rememberUntil: signedIn + REMEMBER_ME_MS, signedInAt: signedIn };
    expect(decideSession(clock)).toEqual({ decision: 'end', reason: 'idle' });
    // control: the same session on the clock it was signed in on is kept.
    expect(decideSession({ ...clock, now: signedIn + 1000, lastActivity: signedIn - 2 * 60 * 60 * 1000 }).decision).toBe('keep');
  });
});

describe('a session that is not remembered', () => {
  it('ends after 61 idle minutes', () => {
    expect(decideSession(clock({ lastActivity: NOW - 61 * MIN }))).toEqual({ decision: 'end', reason: 'idle' });
    // control: active a minute ago it is kept.
    expect(decideSession(clock({ lastActivity: NOW - MIN })).decision).toBe('keep');
  });

  it('is kept after 59 idle minutes, and after the 21 that ended it until 01.12.2026', () => {
    expect(decideSession(clock({ lastActivity: NOW - 59 * MIN }))).toEqual({ decision: 'keep', reason: 'active' });
    expect(decideSession(clock({ lastActivity: NOW - 21 * MIN }))).toEqual({ decision: 'keep', reason: 'active' });
    // control: past the 60 minutes it ends.
    expect(decideSession(clock({ lastActivity: NOW - 60 * MIN - 1 })).reason).toBe('idle');
  });

  it('is kept at exactly 60 minutes, the same boundary as before', () => {
    // The old rule ended only on `> SESSION_TIMEOUT`; the boundary keeps its meaning.
    expect(decideSession(clock({ lastActivity: NOW - 60 * MIN })).reason).toBe('active');
    // control: a millisecond more ends it.
    expect(decideSession(clock({ lastActivity: NOW - 60 * MIN - 1 })).reason).toBe('idle');
  });

  it('is kept within five minutes of a sign-in although no activity is recent', () => {
    // A reset or invitation link signs in a browser nobody used for days.
    const linked = clock({ signedInAt: NOW - 4 * MIN, lastActivity: NOW - 3 * DAY });
    expect(decideSession(linked)).toEqual({ decision: 'keep', reason: 'fresh_sign_in' });
    // control: six minutes after the sign-in the idle rule decides, and ends.
    expect(decideSession({ ...linked, signedInAt: NOW - 6 * MIN }).reason).toBe('idle');
  });

  it('does not read a sign-in far in the future as fresh (a browser clock behind the server)', () => {
    const skewed = clock({ signedInAt: NOW + 2 * HOUR, lastActivity: NOW - 2 * HOUR });
    expect(decideSession(skewed).reason).toBe('idle');
    // control: a server clock a minute ahead is still within the allowance.
    expect(decideSession({ ...skewed, signedInAt: NOW + MIN }).reason).toBe('fresh_sign_in');
  });

  it('ends when no activity was ever recorded and the sign-in is not fresh', () => {
    expect(decideSession(clock({ lastActivity: null }))).toEqual({ decision: 'end', reason: 'no_activity_recorded' });
    // control: within the fresh allowance the same missing value is forgiven.
    expect(decideSession(clock({ lastActivity: null, signedInAt: NOW - MIN })).reason).toBe('fresh_sign_in');
    // control: with an unknown sign-in time it still ends.
    expect(decideSession(clock({ lastActivity: null, signedInAt: null })).reason).toBe('no_activity_recorded');
  });
});

describe('when the timer looks again', () => {
  it('waits for the idle deadline', () => {
    expect(nextCheckDelay(clock({ lastActivity: NOW - 5 * MIN }))).toBe(55 * MIN);
  });

  it('waits for the later of the fresh and the idle deadline', () => {
    expect(nextCheckDelay(clock({ signedInAt: NOW - MIN, lastActivity: NOW - 59 * MIN }))).toBe(4 * MIN);
    // control: without the fresh sign-in, only the idle deadline counts.
    expect(nextCheckDelay(clock({ lastActivity: NOW - 59 * MIN }))).toBe(MIN);
  });

  it('caps a remembered deadline at an hour, beyond what setTimeout can hold', () => {
    expect(MAX_CHECK_INTERVAL_MS).toBe(HOUR);
    expect(nextCheckDelay(clock({ rememberUntil: NOW + 29 * DAY }))).toBe(MAX_CHECK_INTERVAL_MS);
    expect(nextCheckDelay(clock({ rememberUntil: NOW + 10 * MIN }))).toBe(10 * MIN);
  });

  it('never clamps a session that is not remembered: its deadline is at most the idle limit away', () => {
    // Just active: the whole hour, exactly, and not a millisecond cut off.
    expect(nextCheckDelay(clock({ lastActivity: NOW }))).toBe(SESSION_IDLE_TIMEOUT_MS);
    expect(nextCheckDelay(clock({ lastActivity: NOW - 1 }))).toBe(SESSION_IDLE_TIMEOUT_MS - 1);
  });

  it('never re-arms sooner than a second', () => {
    expect(nextCheckDelay(clock({ lastActivity: NOW - 60 * MIN }))).toBe(MIN_CHECK_INTERVAL_MS);
    expect(nextCheckDelay(clock({ lastActivity: null, signedInAt: null }))).toBe(MIN_CHECK_INTERVAL_MS);
  });

  it('waits for a remembered end, not the idle deadline', () => {
    expect(nextCheckDelay(clock({ rememberUntil: NOW + 10 * MIN, lastActivity: NOW - 59 * MIN }))).toBe(10 * MIN);
    // control: the same clock without the remembered end waits for the idle deadline.
    expect(nextCheckDelay(clock({ rememberUntil: null, lastActivity: NOW - 59 * MIN }))).toBe(MIN);
  });
});

describe('the stored values', () => {
  it('reads epoch milliseconds and nothing else', () => {
    expect(parseStoredMs(String(NOW))).toBe(NOW);
    expect(parseStoredMs(null)).toBeNull();
    expect(parseStoredMs('')).toBeNull();
    expect(parseStoredMs('soon')).toBeNull();
  });

  it('reads GoTrue’s last_sign_in_at', () => {
    expect(parseSignedInAt('2026-12-01T12:00:00Z')).toBe(NOW);
    expect(parseSignedInAt(null)).toBeNull();
    expect(parseSignedInAt('yesterday')).toBeNull();
  });
});
