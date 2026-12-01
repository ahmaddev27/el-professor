import {
  ACTIVITY_WRITE_THROTTLE_MS,
  LAST_ACTIVITY_KEY,
  REMEMBER_ME_MS,
  REMEMBER_UNTIL_KEY,
  decideSession,
  nextCheckDelay,
  parseStoredMs,
  type SessionClock,
  type SessionDecision,
} from './sessionPolicy';

/**
 * The tab's half of the session rule: the timer, the activity throttle, and
 * the storage they share with every other tab. No React, so the tests drive it
 * with fake timers and a fake store; `AuthContext` only wires it up.
 *
 * Two defects of the timer it replaces are the reason it re-reads storage:
 *
 * - **One idle tab signed every tab out.** Each tab armed its own
 *   `setTimeout` for the idle limit (20 minutes then) from its own clicks and
 *   signed out when it fired, although `lastActivity` is one value shared by
 *   all tabs. A tab left open in the background ended the session the user
 *   was working in next door. Now the timer reads `lastActivity` (and
 *   `rememberUntil`) again when it fires, and re-arms when another tab was
 *   active since.
 * - **Activity after the deadline revived the session.** A laptop that slept
 *   holds its timers; the first click after waking wrote a fresh
 *   `lastActivity` before the overdue timer ran. Now activity is checked
 *   against the rule before it is recorded.
 */

/**
 * What counts as a person using the page. Reading counts (scroll, wheel, a
 * moving mouse), not only clicks and typing as before, and so does coming
 * back to the tab (`visibilitychange` to visible, wired beside these). A
 * mousemove fires constantly; the watch drops every call inside the throttle
 * window after one comparison, so listening to it costs nothing measurable.
 */
export const ACTIVITY_EVENTS = ['mousedown', 'keydown', 'touchstart', 'click', 'wheel', 'scroll', 'mousemove'] as const;

export interface SessionWatchDeps {
  /**
   * The clock as it stands now — storage read afresh on every call, because
   * another tab may have written it. Null when there is no session to watch.
   */
  readClock: () => SessionClock | null;
  /** Records activity at the given moment (the shared `lastActivity`). */
  writeActivity: (at: number) => void;
  /** The rule ended the session. Called at most once per decision. */
  onEnd: (decision: SessionDecision) => void;
  now?: () => number;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export interface SessionWatch {
  /** Applies the rule now: ends the session, or (re-)arms the timer. */
  check: () => SessionDecision | null;
  /** A person did something. Checked first, then recorded at most once per throttle window. */
  activity: () => void;
  /** A new sign-in: recorded unconditionally, then armed. */
  signedIn: () => void;
  stop: () => void;
}

export function createSessionWatch(deps: SessionWatchDeps): SessionWatch {
  const now = deps.now ?? (() => Date.now());
  const setTimer = deps.setTimer ?? ((callback: () => void, ms: number) => setTimeout(callback, ms));
  const clearTimer = deps.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  let timer: unknown = null;
  let lastWrite: number | null = null;

  const stop = () => {
    if (timer !== null) clearTimer(timer);
    timer = null;
  };

  const arm = (ms: number) => {
    stop();
    timer = setTimer(() => {
      timer = null;
      check();
    }, ms);
  };

  const check = (): SessionDecision | null => {
    const clock = deps.readClock();
    if (!clock) {
      stop();
      return null;
    }
    const decision = decideSession(clock);
    if (decision.decision === 'end') {
      stop();
      deps.onEnd(decision);
    } else {
      arm(nextCheckDelay(clock));
    }
    return decision;
  };

  const record = (at: number, clock: SessionClock) => {
    deps.writeActivity(at);
    lastWrite = at;
    arm(nextCheckDelay({ ...clock, now: at, lastActivity: at }));
  };

  const activity = () => {
    const at = now();
    if (lastWrite !== null && at - lastWrite >= 0 && at - lastWrite < ACTIVITY_WRITE_THROTTLE_MS) return;
    const clock = deps.readClock();
    if (!clock) return;
    const decision = decideSession({ ...clock, now: at });
    if (decision.decision === 'end') {
      stop();
      deps.onEnd(decision);
      return;
    }
    record(at, clock);
  };

  const signedIn = () => {
    const at = now();
    const clock = deps.readClock();
    if (!clock) return;
    record(at, clock);
  };

  return { check, activity, signedIn, stop };
}

// ─── The shared store ───────────────────────────────────────────────────────

/** The part of `Storage` used here, so a test can pass a plain object. */
export type ClockStore = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** `localStorage`, or null where the browser refuses it (a private window, blocked site data). */
export function browserClockStore(): ClockStore | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

function attempt<T>(run: () => T, fallback: T): T {
  try {
    return run();
  } catch {
    return fallback;
  }
}

export function readLastActivity(store: ClockStore | null): number | null {
  return store ? attempt(() => parseStoredMs(store.getItem(LAST_ACTIVITY_KEY)), null) : null;
}

/**
 * The GoTrue session a token belongs to: the `session_id` claim of its payload,
 * or null. GoTrue mints a new session for every sign-in (password, one-time
 * code, magic link, passkey, OAuth) and keeps it through token refreshes, so it
 * is the one identifier that says "this sign-in" without comparing the
 * browser's clock with the server's. Never throws.
 */
export function sessionIdOf(accessToken: string | null | undefined): string | null {
  if (typeof accessToken !== 'string') return null;
  const payload = accessToken.split('.')[1];
  if (!payload) return null;
  try {
    const base64 = payload.replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    const bytes = Uint8Array.from(atob(padded), c => c.charCodeAt(0));
    const body: unknown = JSON.parse(new TextDecoder().decode(bytes));
    const id = typeof body === 'object' && body !== null ? (body as Record<string, unknown>).session_id : null;
    return typeof id === 'string' && id !== '' ? id : null;
  } catch {
    return null;
  }
}

/**
 * A remembered session's end, stored with the account and the GoTrue session
 * it was chosen for.
 *
 * Bound to the session, not to a moment: a session installed any other way — a
 * one-time code, a reset or invitation link, `/einladung` — has another
 * `session_id` and so never inherits the 30 days of an earlier sign-in, the
 * restore path included. A time comparison would set the browser's clock
 * against the server's. The value is written once, by the screen the sign-in
 * started on, and never extended. A value without `session` (the first format,
 * staging only, 01.12.2026) is not honoured.
 */
interface StoredRemember {
  until: number;
  user: string;
  session: string;
}

function parseStoredRemember(raw: string | null): StoredRemember | null {
  if (!raw) return null;
  try {
    const body: unknown = JSON.parse(raw);
    if (typeof body !== 'object' || body === null) return null;
    const { until, user, session } = body as Record<string, unknown>;
    if (typeof until !== 'number' || !Number.isFinite(until)) return null;
    if (typeof user !== 'string' || user === '') return null;
    if (typeof session !== 'string' || session === '') return null;
    return { until, user, session };
  } catch {
    return null;
  }
}

/** The remembered end for this account and session, or null for any other combination. */
export function readRememberUntil(store: ClockStore | null, userId: string | null, sessionId: string | null): number | null {
  if (!store || !userId || !sessionId) return null;
  const stored = attempt(() => parseStoredRemember(store.getItem(REMEMBER_UNTIL_KEY)), null);
  return stored && stored.user === userId && stored.session === sessionId ? stored.until : null;
}

/**
 * What the sign-in chose: remembered until `now + REMEMBER_ME_MS`, or not
 * remembered. Called once per sign-in by whoever started it (password, Google,
 * passkey), never by the session listener, which also sees sessions other tabs
 * started and would overwrite their choice. A ticked box with no session id to
 * bind to removes the value instead of storing an unbound one (fail-safe).
 *
 * `now` is the browser's clock, never `last_sign_in_at`: the policy measures
 * the cap against the browser's clock, and a server clock a second ahead
 * would make a value it could not honour.
 */
export function recordRememberChoice(
  store: ClockStore | null,
  userId: string,
  sessionId: string | null,
  remember: boolean,
  now: number,
): void {
  if (!store) return;
  attempt(() => {
    if (!remember || !sessionId) return store.removeItem(REMEMBER_UNTIL_KEY);
    const value: StoredRemember = { until: now + REMEMBER_ME_MS, user: userId, session: sessionId };
    return store.setItem(REMEMBER_UNTIL_KEY, JSON.stringify(value));
  }, undefined);
}

/**
 * Removes a stored remembered end that is not this account's, this session's:
 * hygiene, so storage never keeps a value no session can use. The reader is
 * the rule; this only keeps the store honest.
 */
export function discardStaleRememberChoice(store: ClockStore | null, userId: string, sessionId: string | null): void {
  if (!store) return;
  if (readRememberUntil(store, userId, sessionId) === null) attempt(() => store.removeItem(REMEMBER_UNTIL_KEY), undefined);
}

export function writeLastActivity(store: ClockStore | null, at: number): void {
  if (store) attempt(() => store.setItem(LAST_ACTIVITY_KEY, String(at)), undefined);
}

/** Forgets both values: every sign-out, and a restore that found no session. */
export function clearSessionClock(store: ClockStore | null): void {
  if (!store) return;
  attempt(() => store.removeItem(LAST_ACTIVITY_KEY), undefined);
  attempt(() => store.removeItem(REMEMBER_UNTIL_KEY), undefined);
}
