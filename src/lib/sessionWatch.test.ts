import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LAST_ACTIVITY_KEY, REMEMBER_ME_MS, REMEMBER_UNTIL_KEY, type SessionClock, type SessionDecision } from './sessionPolicy';
import {
  ACTIVITY_EVENTS,
  clearSessionClock,
  createSessionWatch,
  discardStaleRememberChoice,
  sessionIdOf,
  readLastActivity,
  readRememberUntil,
  recordRememberChoice,
  type ClockStore,
} from './sessionWatch';

/**
 * The tab's half of the rule, driven with fake timers and one shared store,
 * which is what `localStorage` is to every tab of a browser.
 */

const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const START = Date.UTC(2026, 11, 1, 9, 0, 0);
const USER = 'user-a';
const SESSION = 'session-1';

function memoryStore(): ClockStore & { writes: string[] } {
  const values = new Map<string, string>();
  const writes: string[] = [];
  return {
    writes,
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => { writes.push(key); values.set(key, String(value)); },
    removeItem: key => { values.delete(key); },
  };
}

interface Tab {
  watch: ReturnType<typeof createSessionWatch>;
  ended: SessionDecision[];
}

/**
 * One tab: its own watch and timer over the shared store.
 * `reread: false` is the defect's shape — the clock as it stood when the tab
 * last armed — and is used only as the mutation control.
 */
function openTab(
  store: ClockStore,
  { signedInAt = START - 3 * HOUR, reread = true } = {},
): Tab {
  const ended: SessionDecision[] = [];
  const live = (): SessionClock => ({
    now: Date.now(),
    lastActivity: readLastActivity(store),
    rememberUntil: readRememberUntil(store, USER, SESSION),
    signedInAt,
  });
  let snapshot: SessionClock | null = null;
  const watch = createSessionWatch({
    readClock: () => {
      if (reread) return live();
      snapshot = snapshot ?? live();
      return { ...snapshot, now: Date.now() };
    },
    writeActivity: at => store.setItem(LAST_ACTIVITY_KEY, String(at)),
    onEnd: decision => ended.push(decision),
  });
  return { watch, ended };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('one idle tab no longer signs every tab out', () => {
  it('re-reads the shared activity when its timer fires and re-arms', () => {
    const store = memoryStore();
    const idle = openTab(store);
    const working = openTab(store);
    idle.watch.signedIn();

    // The other tab is used every few minutes for three hours; this one is never touched.
    for (let minute = 1; minute <= 180; minute += 1) {
      vi.advanceTimersByTime(MIN);
      if (minute % 5 === 0) working.watch.activity();
    }
    expect(idle.ended).toEqual([]);
    expect(working.ended).toEqual([]);

    // Once nobody uses any tab, both end at the idle deadline and not before.
    vi.advanceTimersByTime(60 * MIN - SEC);
    expect(idle.ended).toEqual([]);
    vi.advanceTimersByTime(2 * SEC);
    expect(idle.ended.map(d => d.reason)).toEqual(['idle']);
    expect(working.ended.map(d => d.reason)).toEqual(['idle']);
  });

  it('control: without the re-read the idle tab signs out while the other one is in use', () => {
    const store = memoryStore();
    store.setItem(LAST_ACTIVITY_KEY, String(START));
    const idle = openTab(store, { reread: false });
    const working = openTab(store);
    idle.watch.signedIn();
    for (let minute = 1; minute <= 65; minute += 1) {
      vi.advanceTimersByTime(MIN);
      working.watch.activity();
    }
    expect(idle.ended.map(d => d.reason)).toEqual(['idle']);
    expect(working.ended).toEqual([]);
  });
});

describe('activity', () => {
  it('writes at most once per 30 seconds', () => {
    const store = memoryStore();
    const tab = openTab(store);
    tab.watch.signedIn();
    store.writes.length = 0;

    // A mouse moving for two minutes: 1200 events.
    for (let i = 0; i < 1200; i += 1) {
      vi.advanceTimersByTime(100);
      tab.watch.activity();
    }
    expect(store.writes.filter(key => key === LAST_ACTIVITY_KEY)).toHaveLength(4);
    expect(readLastActivity(store)).toBe(START + 2 * MIN);
  });

  it('control: the first event after the window is written', () => {
    const store = memoryStore();
    const tab = openTab(store);
    tab.watch.signedIn();
    store.writes.length = 0;
    vi.advanceTimersByTime(30 * SEC - 1);
    tab.watch.activity();
    expect(store.writes).toEqual([]);
    vi.advanceTimersByTime(1);
    tab.watch.activity();
    expect(store.writes).toEqual([LAST_ACTIVITY_KEY]);
  });

  it('keeps a session in use alive past 60 minutes', () => {
    const store = memoryStore();
    const tab = openTab(store);
    tab.watch.signedIn();
    for (let minute = 1; minute <= 180; minute += 1) {
      vi.advanceTimersByTime(MIN);
      tab.watch.activity();
    }
    expect(tab.ended).toEqual([]);
  });

  it('after the deadline ends the session instead of reviving it (a laptop that slept)', () => {
    const store = memoryStore();
    const tab = openTab(store);
    tab.watch.signedIn();
    // The machine sleeps: the clock moves, the timer does not fire.
    vi.setSystemTime(START + 2 * HOUR);
    tab.watch.activity();
    expect(tab.ended.map(d => d.reason)).toEqual(['idle']);
    expect(readLastActivity(store)).toBe(START);
  });

  it('control: before the deadline the same event is recorded', () => {
    const store = memoryStore();
    const tab = openTab(store);
    tab.watch.signedIn();
    vi.setSystemTime(START + 59 * MIN);
    tab.watch.activity();
    expect(tab.ended).toEqual([]);
    expect(readLastActivity(store)).toBe(START + 59 * MIN);
  });

  it('is recorded on a remembered session idle for hours, which the idle rule would have ended', () => {
    const store = memoryStore();
    recordRememberChoice(store, USER, SESSION, true, START - 2 * HOUR);
    store.setItem(LAST_ACTIVITY_KEY, String(START - 2 * HOUR));
    const tab = openTab(store);
    tab.watch.activity();
    expect(tab.ended).toEqual([]);
    expect(readLastActivity(store)).toBe(START);
  });

  it('control: the same click on the same clock without the box ends the session and records nothing', () => {
    const store = memoryStore();
    store.setItem(LAST_ACTIVITY_KEY, String(START - 2 * HOUR));
    const tab = openTab(store);
    tab.watch.activity();
    expect(tab.ended.map(d => d.reason)).toEqual(['idle']);
    expect(readLastActivity(store)).toBe(START - 2 * HOUR);
  });

  it('counts reading: scroll, wheel, a moving mouse and keys', () => {
    expect(ACTIVITY_EVENTS).toEqual(expect.arrayContaining(['scroll', 'wheel', 'mousemove', 'keydown', 'mousedown', 'touchstart', 'click']));
  });
});

describe('a remembered session', () => {
  it('survives hours of nobody using it, and ends at 30 days whatever happens', () => {
    const store = memoryStore();
    recordRememberChoice(store, USER, SESSION, true, START);
    const tab = openTab(store);
    tab.watch.signedIn();

    vi.advanceTimersByTime(29 * 24 * HOUR);
    expect(tab.ended).toEqual([]);

    // Activity on the last day does not move the end.
    tab.watch.activity();
    vi.advanceTimersByTime(24 * HOUR - SEC);
    expect(tab.ended).toEqual([]);
    vi.advanceTimersByTime(HOUR);
    expect(tab.ended.map(d => d.reason)).toEqual(['remember_expired']);
  });

  it('control: the same day without the choice ends after 60 idle minutes, and not before', () => {
    const store = memoryStore();
    recordRememberChoice(store, USER, SESSION, false, START);
    const tab = openTab(store);
    tab.watch.signedIn();
    vi.advanceTimersByTime(59 * MIN);
    expect(tab.ended).toEqual([]);
    vi.advanceTimersByTime(2 * MIN);
    expect(tab.ended.map(d => d.reason)).toEqual(['idle']);
  });
});

describe('the stored choice', () => {
  it('belongs to the account it was made for', () => {
    const store = memoryStore();
    recordRememberChoice(store, USER, SESSION, true, START);
    expect(readRememberUntil(store, USER, SESSION)).toBe(START + REMEMBER_ME_MS);
    // control: another account installed in the same browser does not inherit it.
    expect(readRememberUntil(store, 'user-b', SESSION)).toBeNull();
  });

  it('is removed by an unticked sign-in and by a sign-out', () => {
    const store = memoryStore();
    recordRememberChoice(store, USER, SESSION, true, START);
    recordRememberChoice(store, USER, SESSION, false, START);
    expect(store.getItem(REMEMBER_UNTIL_KEY)).toBeNull();

    recordRememberChoice(store, USER, SESSION, true, START);
    store.setItem(LAST_ACTIVITY_KEY, String(START));
    clearSessionClock(store);
    expect(store.getItem(REMEMBER_UNTIL_KEY)).toBeNull();
    expect(store.getItem(LAST_ACTIVITY_KEY)).toBeNull();
  });

  it('reads a malformed value as not remembered', () => {
    const store = memoryStore();
    for (const raw of ['{', 'null', '42', '{"until":"soon","user":"user-a","session":"session-1"}', '{"until":1,"user":"","session":"session-1"}', '{"until":1,"user":"user-a","session":""}']) {
      store.setItem(REMEMBER_UNTIL_KEY, raw);
      expect(readRememberUntil(store, USER, SESSION)).toBeNull();
    }
    // control: the shape the sign-in writes is read.
    store.setItem(REMEMBER_UNTIL_KEY, JSON.stringify({ until: START, user: USER, session: SESSION }));
    expect(readRememberUntil(store, USER, SESSION)).toBe(START);
  });

  it('survives a store that refuses every call', () => {
    const refusing: ClockStore = {
      getItem: () => { throw new Error('blocked'); },
      setItem: () => { throw new Error('blocked'); },
      removeItem: () => { throw new Error('blocked'); },
    };
    expect(() => recordRememberChoice(refusing, USER, SESSION, true, START)).not.toThrow();
    expect(readRememberUntil(refusing, USER, SESSION)).toBeNull();
    expect(readLastActivity(refusing)).toBeNull();
    expect(() => clearSessionClock(refusing)).not.toThrow();
  });
});

describe('stop', () => {
  it('disarms the timer', () => {
    const store = memoryStore();
    const tab = openTab(store);
    tab.watch.signedIn();
    tab.watch.stop();
    vi.advanceTimersByTime(HOUR);
    expect(tab.ended).toEqual([]);
  });
});


function jwt(payload: unknown): string {
  const b64url = (text: string) => Buffer.from(text).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${b64url('{"alg":"HS256"}')}.${b64url(JSON.stringify(payload))}.sig`;
}

describe('sessionIdOf', () => {
  it('reads session_id from a token payload', () => {
    expect(sessionIdOf(jwt({ sub: USER, session_id: 'abc-123' }))).toBe('abc-123');
  });

  it('reads base64url with - and _ and no padding', () => {
    // "???>>>" encodes with '/' and '+' in plain base64, so '_' and '-' here.
    const id = '???>>>~~~';
    const token = jwt({ session_id: id });
    expect(token.split('.')[1]).toMatch(/[-_]/);
    expect(sessionIdOf(token)).toBe(id);
  });

  it('is null for a malformed token, no claim, an empty or non-string claim, and no token', () => {
    for (const bad of ['', 'x', 'a.b.c', 'a.!!!.c', jwt({ sub: USER }), jwt({ session_id: '' }), jwt({ session_id: 7 }), jwt(null), null, undefined]) {
      expect(sessionIdOf(bad as string | null | undefined)).toBeNull();
    }
  });
});

describe('the remembered end is bound to the GoTrue session', () => {
  it('is honoured for the same account and session', () => {
    const store = memoryStore();
    recordRememberChoice(store, USER, 'S1', true, START);
    expect(readRememberUntil(store, USER, 'S1')).toBe(START + REMEMBER_ME_MS);
  });

  it('is not honoured for another session of the same account (a code, a link, /einladung)', () => {
    const store = memoryStore();
    recordRememberChoice(store, USER, 'S1', true, START);
    expect(readRememberUntil(store, USER, 'S2')).toBeNull();
  });

  it('is not honoured for another account, for the old format, or for a null session', () => {
    const store = memoryStore();
    recordRememberChoice(store, 'user-b', 'S1', true, START);
    expect(readRememberUntil(store, USER, 'S1')).toBeNull();
    store.setItem(REMEMBER_UNTIL_KEY, JSON.stringify({ until: START, user: USER }));
    expect(readRememberUntil(store, USER, 'S1')).toBeNull();
    recordRememberChoice(store, USER, 'S1', true, START);
    expect(readRememberUntil(store, USER, null)).toBeNull();
  });

  it('control: a ticked box with no session id stores nothing, never an unbound value', () => {
    const store = memoryStore();
    recordRememberChoice(store, USER, 'S1', true, START);
    recordRememberChoice(store, USER, null, true, START);
    expect(store.getItem(REMEMBER_UNTIL_KEY)).toBeNull();
  });

  it('discard removes a value no session can use and keeps this session\'s', () => {
    const store = memoryStore();
    recordRememberChoice(store, USER, 'S1', true, START);
    discardStaleRememberChoice(store, USER, 'S1');
    expect(readRememberUntil(store, USER, 'S1')).not.toBeNull();
    discardStaleRememberChoice(store, USER, 'S2');
    expect(store.getItem(REMEMBER_UNTIL_KEY)).toBeNull();
    expect(() => discardStaleRememberChoice(null, USER, 'S1')).not.toThrow();
  });
});
