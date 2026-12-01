/**
 * When a signed-in browser session ends on its own: the one rule, as a pure
 * function (owner's decision of 01.12.2026, "Angemeldet bleiben").
 *
 * Nothing here reads storage, a clock or React: `AuthContext` gathers the
 * inputs and acts on the answer, on restore, on its timer and before it counts
 * a moment of activity. The tests vary each input on its own.
 *
 * Two modes, and which one a session is in is decided once, at sign-in:
 *
 * - **Remembered** ("Angemeldet bleiben" ticked). The session lasts until
 *   `rememberUntil`, which is the sign-in moment plus `REMEMBER_ME_MS`, and the
 *   idle rule does not apply. Activity never moves `rememberUntil`: the 30 days
 *   are counted from the sign-in, never from the last click.
 * - **Not remembered** (the default, and every session before this release).
 *   The 20-minute idle rule, with the five-minute allowance for a session that
 *   was minted moments ago by a reset or invitation link.
 *
 * **A platform account is always in the second mode**, whatever the box said
 * (steering default; NEEDS-OWNER: the owner is asked to confirm it). The screen
 * says nothing about it.
 *
 * **`rememberUntil` is not a credential.** It lives in this browser's
 * `localStorage` beside the refresh token itself; whoever can write it can read
 * the token and use it from anywhere, idle rule or not. Forging it buys nothing
 * a token holder does not already have. GoTrue is unchanged: its refresh tokens
 * carry no lifetime cap of their own on our stacks, so the 30 days are the
 * browser's rule, enforced here.
 */

/** The idle rule: a session nobody touched for this long ends. */
export const SESSION_IDLE_TIMEOUT_MS = 20 * 60 * 1000;

/** How long a remembered session lasts, counted from its sign-in. Named once. */
export const REMEMBER_ME_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * A session whose account signed in this recently is not stale, whatever
 * `lastActivity` says. It exists for reset and invitation links: they mint a
 * session in a browser that usually holds no recent activity, and without the
 * allowance every such link ended in "Link ungültig".
 */
export const FRESH_SIGN_IN_MS = 5 * 60 * 1000;

/** At most one write of `lastActivity` per tab in this window. */
export const ACTIVITY_WRITE_THROTTLE_MS = 30 * 1000;

/**
 * The longest the timer waits before it looks again. A remembered session's
 * next deadline is up to 30 days away, beyond what `setTimeout` can hold
 * (2^31 − 1 ms, about 24.8 days, after which it fires at once); and a laptop
 * that slept should be looked at again soon after it wakes.
 */
export const MAX_CHECK_INTERVAL_MS = 60 * 60 * 1000;

/** The timer never re-arms sooner than this, so a deadline on the boundary cannot spin. */
export const MIN_CHECK_INTERVAL_MS = 1000;

/** `localStorage` key of the last activity in any tab of this browser (epoch ms). Unchanged name. */
export const LAST_ACTIVITY_KEY = 'lastActivity';

/**
 * `localStorage` key of a remembered session's end and the account it was
 * chosen for (`{"until": epoch ms, "user": id}`, see `sessionWatch.ts`).
 * Absent, or naming another account = not remembered.
 */
export const REMEMBER_UNTIL_KEY = 'el-professor.remember-until';

export interface SessionClock {
  now: number;
  /** The last activity any tab of this browser recorded, or null for none. */
  lastActivity: number | null;
  /** A remembered session's end, or null when the session is not remembered. */
  rememberUntil: number | null;
  /** The account's last sign-in (`user.last_sign_in_at`), or null when unknown. */
  signedInAt: number | null;
  isPlatformStaff: boolean;
}

export type SessionReason =
  | 'remembered'
  | 'remember_expired'
  | 'fresh_sign_in'
  | 'active'
  | 'idle'
  | 'no_activity_recorded';

export interface SessionDecision {
  decision: 'keep' | 'end';
  reason: SessionReason;
}

const keep = (reason: SessionReason): SessionDecision => ({ decision: 'keep', reason });
const end = (reason: SessionReason): SessionDecision => ({ decision: 'end', reason });

/**
 * The remembered end this clock may honour, or null.
 *
 * A value further ahead than a sign-in made *now* could produce was never
 * written by this code: a clock set back, or a hand edit. It is ignored —
 * the session falls back to the idle rule — rather than honoured, so nothing
 * can stretch the 30 days.
 */
function honouredRememberUntil({ now, rememberUntil, isPlatformStaff }: SessionClock): number | null {
  if (isPlatformStaff || rememberUntil === null || !Number.isFinite(rememberUntil)) return null;
  return rememberUntil > now + REMEMBER_ME_MS ? null : rememberUntil;
}

/**
 * Within the allowance in either direction. `last_sign_in_at` is the server's
 * clock and `now` the browser's; bounding both sides keeps a browser whose
 * clock runs behind from reading every session as fresh for ever.
 */
function isFreshSignIn({ now, signedInAt }: SessionClock): boolean {
  return signedInAt !== null && Number.isFinite(signedInAt) && Math.abs(now - signedInAt) < FRESH_SIGN_IN_MS;
}

/** Keep or end the session, and why. */
export function decideSession(clock: SessionClock): SessionDecision {
  const until = honouredRememberUntil(clock);
  if (until !== null) return clock.now < until ? keep('remembered') : end('remember_expired');

  if (isFreshSignIn(clock)) return keep('fresh_sign_in');
  // No activity recorded at all, past the fresh allowance: nothing says anyone
  // used this browser recently, so the session ends — today's meaning, kept.
  // Every sign-in path writes `lastActivity` (AuthContext's SIGNED_IN branch),
  // so this is a cleared or blocked store, not an ordinary session.
  if (clock.lastActivity === null || !Number.isFinite(clock.lastActivity)) return end('no_activity_recorded');
  return clock.now - clock.lastActivity <= SESSION_IDLE_TIMEOUT_MS ? keep('active') : end('idle');
}

/**
 * The decision while the profile, and with it whether this is a platform
 * account, is not known yet (the restore path, before the profile loads).
 *
 * It ends the session only when both readings end it. When they differ — a
 * remembered session idle past 20 minutes — the session is kept for now and
 * AuthContext decides again the moment the profile has answered, before it
 * stops showing the spinner.
 */
export function decideSessionBeforeProfile(clock: Omit<SessionClock, 'isPlatformStaff'>): SessionDecision {
  const asCompanyUser = decideSession({ ...clock, isPlatformStaff: false });
  const asPlatform = decideSession({ ...clock, isPlatformStaff: true });
  if (asCompanyUser.decision === 'end' && asPlatform.decision === 'end') return asCompanyUser;
  return asCompanyUser.decision === 'keep' ? asCompanyUser : asPlatform;
}

/**
 * How long until the decision could change from keep to end, clamped to
 * [`MIN_CHECK_INTERVAL_MS`, `MAX_CHECK_INTERVAL_MS`]. Only meaningful for a
 * clock `decideSession` keeps.
 */
export function nextCheckDelay(clock: SessionClock): number {
  const until = honouredRememberUntil(clock);
  let deadline: number;
  if (until !== null) {
    deadline = until;
  } else {
    const freshEnds = isFreshSignIn(clock) ? (clock.signedInAt as number) + FRESH_SIGN_IN_MS : -Infinity;
    const idleEnds = clock.lastActivity !== null ? clock.lastActivity + SESSION_IDLE_TIMEOUT_MS : -Infinity;
    deadline = Math.max(freshEnds, idleEnds);
  }
  const delay = deadline - clock.now;
  if (!Number.isFinite(delay)) return MIN_CHECK_INTERVAL_MS;
  return Math.min(MAX_CHECK_INTERVAL_MS, Math.max(MIN_CHECK_INTERVAL_MS, delay));
}

/** Parses a stored epoch-millisecond value; anything else is null. */
export function parseStoredMs(raw: string | null): number | null {
  if (raw === null || raw.trim() === '') return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

/** `user.last_sign_in_at` as epoch ms, or null. */
export function parseSignedInAt(lastSignInAt: string | null | undefined): number | null {
  if (!lastSignInAt) return null;
  const value = Date.parse(lastSignInAt);
  return Number.isFinite(value) ? value : null;
}
