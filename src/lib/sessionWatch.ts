import {
  ACTIVITY_WRITE_THROTTLE_MS,
  LAST_ACTIVITY_KEY,
  REMEMBER_ME_MS,
  REMEMBER_UNTIL_KEY,
  decideSession,
  decideSessionBeforeProfile,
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
 * - **One idle tab signed every tab out.** Each tab armed its own 20-minute
 *   `setTimeout` from its own clicks and signed out when it fired, although
 *   `lastActivity` is one value shared by all tabs. A tab left open in the
 *   background ended the session the user was working in next door. Now the
 *   timer reads `lastActivity` (and `rememberUntil`) again when it fires, and
 *   re-arms when another tab was active since.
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

/** The inputs of the rule, with whether this is a platform account possibly not known yet. */
export type WatchClock = Omit<SessionClock, 'isPlatformStaff'> & { isPlatformStaff: boolean | null };

/** Decides with what is known: before the profile has answered, both readings must end it. */
export function decideWatchClock(clock: WatchClock): SessionDecision {
  if (clock.isPlatformStaff === null) return decideSessionBeforeProfile(clock);
  return decideSession({ ...clock, isPlatformStaff: clock.isPlatformStaff });
}

/**
 * Activity is recorded only when every reading keeps the session. Before the
 * profile has answered, a click must neither end a session the platform rule
 * may still keep nor revive one it is about to end: a remembered platform
 * account idle for two hours would otherwise get a fresh `lastActivity` from
 * the click it made while the spinner showed, and the 20-minute rule, asked
 * a moment later with the profile known, would find it active.
 */
function keptByEveryReading(clock: WatchClock): boolean {
  if (clock.isPlatformStaff !== null) return decideSession({ ...clock, isPlatformStaff: clock.isPlatformStaff }).decision === 'keep';
  return decideSession({ ...clock, isPlatformStaff: false }).decision === 'keep'
    && decideSession({ ...clock, isPlatformStaff: true }).decision === 'keep';
}

function delayFor(clock: WatchClock): number {
  return nextCheckDelay({ ...clock, isPlatformStaff: clock.isPlatformStaff ?? false });
}

export interface SessionWatchDeps {
  /**
   * The clock as it stands now — storage read afresh on every call, because
   * another tab may have written it. Null when there is no session to watch.
   */
  readClock: () => WatchClock | null;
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
    const decision = decideWatchClock(clock);
    if (decision.decision === 'end') {
      stop();
      deps.onEnd(decision);
    } else {
      arm(delayFor(clock));
    }
    return decision;
  };

  const record = (at: number, clock: WatchClock) => {
    deps.writeActivity(at);
    lastWrite = at;
    arm(delayFor({ ...clock, now: at, lastActivity: at }));
  };

  const activity = () => {
    const at = now();
    if (lastWrite !== null && at - lastWrite >= 0 && at - lastWrite < ACTIVITY_WRITE_THROTTLE_MS) return;
    const clock = deps.readClock();
    if (!clock) return;
    const atClock = { ...clock, now: at };
    const decision = decideWatchClock(atClock);
    if (decision.decision === 'end') {
      stop();
      deps.onEnd(decision);
      return;
    }
    if (keptByEveryReading(atClock)) record(at, clock);
    else arm(delayFor(atClock));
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
 * A remembered session's end, stored with the account it was chosen for.
 *
 * Bound to the account so that a session installed later in the same browser
 * for someone else — a reset or invitation link opened while another account
 * was remembered — never inherits that account's 30 days. The value is
 * written once, by the screen the sign-in started on, and never extended.
 */
interface StoredRemember {
  until: number;
  user: string;
}

function parseStoredRemember(raw: string | null): StoredRemember | null {
  if (!raw) return null;
  try {
    const body: unknown = JSON.parse(raw);
    if (typeof body !== 'object' || body === null) return null;
    const { until, user } = body as Record<string, unknown>;
    if (typeof until !== 'number' || !Number.isFinite(until)) return null;
    if (typeof user !== 'string' || user === '') return null;
    return { until, user };
  } catch {
    return null;
  }
}

/** The remembered end for this account, or null: not remembered, or chosen for another account. */
export function readRememberUntil(store: ClockStore | null, userId: string | null): number | null {
  if (!store || !userId) return null;
  const stored = attempt(() => parseStoredRemember(store.getItem(REMEMBER_UNTIL_KEY)), null);
  return stored && stored.user === userId ? stored.until : null;
}

/**
 * What the sign-in chose: remembered until `now + REMEMBER_ME_MS`, or not
 * remembered. Called once per sign-in by whoever started it (password, Google,
 * passkey), never by the session listener, which also sees sessions other tabs
 * started and would overwrite their choice.
 *
 * `now` is the browser's clock, never `last_sign_in_at`: the policy measures
 * the cap against the browser's clock, and a server clock a second ahead
 * would make a value it could not honour.
 */
export function recordRememberChoice(store: ClockStore | null, userId: string, remember: boolean, now: number): void {
  if (!store) return;
  attempt(() => {
    if (!remember) return store.removeItem(REMEMBER_UNTIL_KEY);
    const value: StoredRemember = { until: now + REMEMBER_ME_MS, user: userId };
    return store.setItem(REMEMBER_UNTIL_KEY, JSON.stringify(value));
  }, undefined);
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
