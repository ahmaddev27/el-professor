import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { settle } from '../test-utils/tree';
import { createFakeSupabase } from '../test-utils/fakeSupabase';
import { LAST_ACTIVITY_KEY, REMEMBER_ME_MS, REMEMBER_UNTIL_KEY } from '../lib/sessionPolicy';

/**
 * The restore path of AuthProvider asks the session rule, and a session the
 * rule ends is signed out of THIS browser only.
 *
 * What is varied is what a reopened browser finds in `localStorage` — the last
 * activity, the remembered end — and whether the profile says platform, which
 * must change nothing (owner, 01.12.2026: every account follows the box). What
 * is measured is the one call that matters: `supabase.auth.signOut`, and with
 * which scope. A global sign-out here is the defect measured on staging on
 * 01.12.2026: one browser idle past the limit (20 minutes then) revoked the
 * account's sessions on every other device.
 */

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const USER_ID = 'user-a';

let isPlatform = false;
const signOut = vi.fn<(options?: { scope?: string }) => Promise<{ error: null }>>(async () => ({ error: null }));

const fake = createFakeSupabase(call => {
  if (call.table === 'user_profiles') {
    return {
      data: [{ id: 1, user_id: USER_ID, role: 'admin', company_id: null, is_super_admin: isPlatform, status: 'active', must_change_password: false }],
      error: null,
    };
  }
  return { data: null, error: null };
});

let storedSession: unknown = null;
const supabaseMock = {
  ...fake.client,
  auth: {
    getSession: async () => ({ data: { session: storedSession }, error: null }),
    onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => {} } } }),
    signOut,
  },
};

vi.mock('../lib/supabase', () => ({
  AUTH_STORAGE_KEY: 'test-auth',
  isSupabaseConfigured: true,
  get supabase() { return supabaseMock; },
}));

const { AuthProvider, useAuth } = await import('./AuthContext');

/** What the app would see: whether it is still on the spinner, and who is signed in. */
const seen: { loading: boolean; user: string | null }[] = [];
const lastSeen = () => seen[seen.length - 1];
function Probe() {
  const { loading, user } = useAuth();
  seen.push({ loading, user: user?.id ?? null });
  return null;
}

function memoryStorage() {
  const items = new Map<string, string>();
  return {
    items,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => { items.set(key, String(value)); },
    removeItem: (key: string) => { items.delete(key); },
  };
}

let storage = memoryStorage();
let renderer: ReactTestRenderer | null = null;

function aSession(signedInAgo: number) {
  return {
    access_token: 'not-a-token',
    refresh_token: 'not-a-token',
    user: { id: USER_ID, app_metadata: { provider: 'email' }, last_sign_in_at: new Date(Date.now() - signedInAgo).toISOString() },
  };
}

async function reopenBrowser(): Promise<void> {
  await act(async () => { renderer = create(createElement(AuthProvider, null, createElement(Probe))); });
  await settle(12);
}

const scopes = () => signOut.mock.calls.map(([options]) => options?.scope ?? 'global');

/** The listeners AuthProvider puts on `document`, so a test can bring the tab back. */
let listeners = new Map<string, Set<() => void>>();
function fakeDocument() {
  listeners = new Map();
  return {
    visibilityState: 'visible',
    addEventListener: (type: string, listener: () => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)?.add(listener);
    },
    removeEventListener: (type: string, listener: () => void) => { listeners.get(type)?.delete(listener); },
  };
}

let clockSpy: { mockRestore: () => void } | null = null;

/** The browser's clock moves on by `ms` (nothing ran meanwhile, as in a hidden tab), then the tab is shown again. */
async function comeBackAfter(ms: number): Promise<void> {
  const later = Date.now() + ms;
  clockSpy = vi.spyOn(Date, 'now').mockReturnValue(later);
  await act(async () => { listeners.get('visibilitychange')?.forEach(listener => listener()); });
  await settle();
}

beforeEach(() => {
  storage = memoryStorage();
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('document', fakeDocument());
  signOut.mockReset();
  signOut.mockImplementation(async () => ({ error: null }));
  fake.calls.length = 0;
  seen.length = 0;
  isPlatform = false;
  storedSession = aSession(3 * HOUR);
});

afterEach(() => {
  act(() => { renderer?.unmount(); });
  renderer = null;
  clockSpy?.mockRestore();
  clockSpy = null;
  vi.unstubAllGlobals();
});

const remember = (until: number) => storage.setItem(REMEMBER_UNTIL_KEY, JSON.stringify({ until, user: USER_ID }));
const lastActive = (ago: number) => storage.setItem(LAST_ACTIVITY_KEY, String(Date.now() - ago));

describe('reopening the browser', () => {
  it('signs a session idle for 61 minutes out of this browser only', async () => {
    lastActive(61 * MIN);
    await reopenBrowser();
    expect(scopes()).toEqual(['local']);
    expect(storage.getItem(LAST_ACTIVITY_KEY)).toBeNull();
  });

  it('control: a session idle for 59 minutes is kept, and so is one idle for the 21 that ended it before', async () => {
    lastActive(59 * MIN);
    await reopenBrowser();
    expect(scopes()).toEqual([]);
    act(() => { renderer?.unmount(); });
    lastActive(21 * MIN);
    await reopenBrowser();
    expect(scopes()).toEqual([]);
  });

  it('decides before it asks for the profile, so an ended session loads nothing', async () => {
    lastActive(61 * MIN);
    await reopenBrowser();
    expect(fake.calls.filter(call => call.table === 'user_profiles')).toEqual([]);
    // control: a kept session does load it.
    act(() => { renderer?.unmount(); });
    lastActive(MIN);
    await reopenBrowser();
    expect(fake.calls.filter(call => call.table === 'user_profiles').length).toBeGreaterThan(0);
  });

  it('holds the spinner until a session it ends is signed out, so the app never flashes', async () => {
    lastActive(2 * HOUR);
    let finish!: () => void;
    signOut.mockImplementation(() => new Promise(resolve => { finish = () => resolve({ error: null }); }));
    await reopenBrowser();
    expect(scopes()).toEqual(['local']);
    expect(lastSeen()?.loading).toBe(true);
    await act(async () => { finish(); });
    await settle();
    expect(lastSeen()).toEqual({ loading: false, user: null });
    // Never, at any render, the app with this account and no spinner.
    expect(seen.some(state => !state.loading && state.user === USER_ID)).toBe(false);
  });

  it('control: a session used a minute ago is kept, and opening the page counts as activity', async () => {
    lastActive(MIN);
    await reopenBrowser();
    expect(scopes()).toEqual([]);
    expect(Number(storage.getItem(LAST_ACTIVITY_KEY))).toBeGreaterThan(Date.now() - 5000);
  });

  it('keeps a remembered session nobody touched for two hours', async () => {
    remember(Date.now() + 20 * 24 * HOUR);
    lastActive(2 * HOUR);
    await reopenBrowser();
    expect(scopes()).toEqual([]);
  });

  it('ends a remembered session past its 30 days, however recent the activity', async () => {
    remember(Date.now() - 1000);
    lastActive(MIN);
    await reopenBrowser();
    expect(scopes()).toEqual(['local']);
    expect(storage.getItem(REMEMBER_UNTIL_KEY)).toBeNull();
  });

  it('keeps a remembered platform account inside its 30 days, idle for hours, like any account', async () => {
    isPlatform = true;
    remember(Date.now() + REMEMBER_ME_MS - HOUR);
    lastActive(5 * HOUR);
    await reopenBrowser();
    expect(scopes()).toEqual([]);
    // The profile has answered, and says platform: nothing changes.
    expect(fake.calls.filter(call => call.table === 'user_profiles').length).toBeGreaterThan(0);
    expect(lastSeen()).toEqual({ loading: false, user: USER_ID });
    // Hidden for more than the idle limit with the profile known, then shown again: still kept.
    await comeBackAfter(61 * MIN);
    expect(scopes()).toEqual([]);
    expect(lastSeen()).toEqual({ loading: false, user: USER_ID });
  });

  it('control: the same platform account past its 30 days ends, out of this browser only', async () => {
    isPlatform = true;
    remember(Date.now() - 1000);
    lastActive(5 * HOUR);
    await reopenBrowser();
    expect(scopes()).toEqual(['local']);
  });

  it('control: the same platform account without the box ends when the tab comes back after 61 minutes', async () => {
    isPlatform = true;
    lastActive(MIN);
    await reopenBrowser();
    expect(scopes()).toEqual([]);
    await comeBackAfter(61 * MIN);
    expect(scopes()).toEqual(['local']);
  });

  it('does not inherit a remembered end chosen for another account', async () => {
    storage.setItem(REMEMBER_UNTIL_KEY, JSON.stringify({ until: Date.now() + 20 * 24 * HOUR, user: 'user-b' }));
    lastActive(2 * HOUR);
    await reopenBrowser();
    expect(scopes()).toEqual(['local']);
  });

  it('keeps a session a reset or invitation link minted moments ago, with no activity at all', async () => {
    storedSession = aSession(MIN);
    await reopenBrowser();
    expect(scopes()).toEqual([]);
  });
});
