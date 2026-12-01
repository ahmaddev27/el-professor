import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LAST_ACTIVITY_KEY, REMEMBER_ME_MS, REMEMBER_UNTIL_KEY, type SessionDecision } from './sessionPolicy';
import {
  ACTIVITY_EVENTS,
  clearSessionClock,
  createSessionWatch,
  readLastActivity,
  readRememberUntil,
  recordRememberChoice,
  type ClockStore,
  type WatchClock,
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
  { signedInAt = START - 3 * HOUR, platform = false as boolean | null, reread = true } = {},
): Tab {
  const ended: SessionDecision[] = [];
  const live = (): WatchClock => ({
    now: Date.now(),
    lastActivity: readLastActivity(store),
    rememberUntil: readRememberUntil(store, USER),
    signedInAt,
    isPlatformStaff: platform,
  });
  let snapshot: WatchClock | null = null;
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

    // The other tab is used every few minutes for an hour; this one is never touched.
    for (let minute = 1; minute <= 60; minute += 1) {
      vi.advanceTimersByTime(MIN);
      if (minute % 5 === 0) working.watch.activity();
    }
    expect(idle.ended).toEqual([]);
    expect(working.ended).toEqual([]);

    // Once nobody uses any tab, both end at the idle deadline and not before.
    vi.advanceTimersByTime(20 * MIN - SEC);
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
    for (let minute = 1; minute <= 25; minute += 1) {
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

  it('keeps a session in use alive past 20 minutes', () => {
    const store = memoryStore();
    const tab = openTab(store);
    tab.watch.signedIn();
    for (let minute = 1; minute <= 90; minute += 1) {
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
    vi.setSystemTime(START + 19 * MIN);
    tab.watch.activity();
    expect(tab.ended).toEqual([]);
    expect(readLastActivity(store)).toBe(START + 19 * MIN);
  });

  it('is not recorded before the profile answers when the platform reading would end the session', () => {
    const store = memoryStore();
    recordRememberChoice(store, USER, true, START - 2 * HOUR);
    store.setItem(LAST_ACTIVITY_KEY, String(START - 2 * HOUR));
    const tab = openTab(store, { platform: null });
    tab.watch.activity();
    expect(tab.ended).toEqual([]);
    expect(readLastActivity(store)).toBe(START - 2 * HOUR);
  });

  it('control: once the account is known to be a company account, it is recorded', () => {
    const store = memoryStore();
    recordRememberChoice(store, USER, true, START - 2 * HOUR);
    store.setItem(LAST_ACTIVITY_KEY, String(START - 2 * HOUR));
    const tab = openTab(store, { platform: false });
    tab.watch.activity();
    expect(tab.ended).toEqual([]);
    expect(readLastActivity(store)).toBe(START);
  });

  it('counts reading: scroll, wheel, a moving mouse and keys', () => {
    expect(ACTIVITY_EVENTS).toEqual(expect.arrayContaining(['scroll', 'wheel', 'mousemove', 'keydown', 'mousedown', 'touchstart', 'click']));
  });
});

describe('a remembered session', () => {
  it('survives hours of nobody using it, and ends at 30 days whatever happens', () => {
    const store = memoryStore();
    recordRememberChoice(store, USER, true, START);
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

  it('control: the same day without the choice ends after 20 idle minutes', () => {
    const store = memoryStore();
    recordRememberChoice(store, USER, false, START);
    const tab = openTab(store);
    tab.watch.signedIn();
    vi.advanceTimersByTime(21 * MIN);
    expect(tab.ended.map(d => d.reason)).toEqual(['idle']);
  });

  it('ends a platform account after 20 idle minutes although the box was ticked', () => {
    const store = memoryStore();
    recordRememberChoice(store, USER, true, START);
    const tab = openTab(store, { platform: true });
    tab.watch.signedIn();
    vi.advanceTimersByTime(21 * MIN);
    expect(tab.ended.map(d => d.reason)).toEqual(['idle']);
  });
});

describe('the stored choice', () => {
  it('belongs to the account it was made for', () => {
    const store = memoryStore();
    recordRememberChoice(store, USER, true, START);
    expect(readRememberUntil(store, USER)).toBe(START + REMEMBER_ME_MS);
    // control: another account installed in the same browser does not inherit it.
    expect(readRememberUntil(store, 'user-b')).toBeNull();
  });

  it('is removed by an unticked sign-in and by a sign-out', () => {
    const store = memoryStore();
    recordRememberChoice(store, USER, true, START);
    recordRememberChoice(store, USER, false, START);
    expect(store.getItem(REMEMBER_UNTIL_KEY)).toBeNull();

    recordRememberChoice(store, USER, true, START);
    store.setItem(LAST_ACTIVITY_KEY, String(START));
    clearSessionClock(store);
    expect(store.getItem(REMEMBER_UNTIL_KEY)).toBeNull();
    expect(store.getItem(LAST_ACTIVITY_KEY)).toBeNull();
  });

  it('reads a malformed value as not remembered', () => {
    const store = memoryStore();
    for (const raw of ['{', 'null', '42', '{"until":"soon","user":"user-a"}', '{"until":1,"user":""}']) {
      store.setItem(REMEMBER_UNTIL_KEY, raw);
      expect(readRememberUntil(store, USER)).toBeNull();
    }
    // control: the shape the sign-in writes is read.
    store.setItem(REMEMBER_UNTIL_KEY, JSON.stringify({ until: START, user: USER }));
    expect(readRememberUntil(store, USER)).toBe(START);
  });

  it('survives a store that refuses every call', () => {
    const refusing: ClockStore = {
      getItem: () => { throw new Error('blocked'); },
      setItem: () => { throw new Error('blocked'); },
      removeItem: () => { throw new Error('blocked'); },
    };
    expect(() => recordRememberChoice(refusing, USER, true, START)).not.toThrow();
    expect(readRememberUntil(refusing, USER)).toBeNull();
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
