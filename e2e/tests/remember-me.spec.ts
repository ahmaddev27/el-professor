import { test, expect, type Browser, type BrowserContextOptions, type Page, type Response } from '@playwright/test';

/**
 * "Angemeldet bleiben" on staging, with one password sign-in (owner's numbers
 * of 01.12.2026: unticked, 60 idle minutes; ticked, 30 days from the sign-in,
 * for every account).
 *
 * A browser restart is a new context holding the old one's storage state:
 * `localStorage` survives (the session, `lastActivity`, the remembered end) and
 * `sessionStorage` does not, which is exactly what closing a browser does.
 *
 * Time is moved by ageing what the browser stored, never its clock: each
 * reopened browser finds a sign-in and a last activity that lie the given time
 * in the past (`last_sign_in_at` in the stored session, `lastActivity`, and
 * the remembered end the sign-in would have written). Moving the clock past
 * the access token's hour would make supabase-js read every token GoTrue
 * hands it as already expired and ask for another on almost every request, a
 * storm against the `/token` budget (60 per 5 minutes per address) that other
 * runs share; ageing the stored values keeps the token valid, so no step asks
 * GoTrue for a token. That a session older than an hour is refreshed and keeps
 * working was measured against staging's API directly (HANDOFF, 01.12.2026).
 *
 * The rule's own sign-out (`scope: 'local'`) ends the one session every step
 * shares, so the first step it ends is answered in the browser, and only the
 * last one reaches GoTrue: that is the clean-up, and it shows the sign-out is
 * this session's alone.
 */

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const REMEMBER_ME_MS = 30 * DAY;
const SESSION_KEY = 'receipt-app-auth';
const REMEMBER_KEY = 'el-professor.remember-until';
const ACTIVITY_KEY = 'lastActivity';

type StorageState = Exclude<BrowserContextOptions['storageState'], string | undefined>;

/** The storage state with the app origin's `localStorage` changed by `edit`. */
function withLocalStorage(state: StorageState, edit: (items: Map<string, string>) => void): StorageState {
  return {
    ...state,
    origins: state.origins.map(origin => {
      const items = new Map(origin.localStorage.map(({ name, value }) => [name, value]));
      if (items.has(SESSION_KEY)) edit(items);
      return { ...origin, localStorage: [...items].map(([name, value]) => ({ name, value })) };
    }),
  };
}

interface Age {
  /** How long ago the sign-in was. */
  signedIn: number;
  /** How long ago any tab was last used. */
  idle: number;
  /** Whether the box was ticked at that sign-in. */
  remembered: boolean;
}

/** What a browser reopened now finds, had the sign-in and the last activity been that long ago. */
function aged(state: StorageState, age: Age): StorageState {
  const now = Date.now();
  return withLocalStorage(state, items => {
    const session = JSON.parse(items.get(SESSION_KEY)!) as { user: { id: string; last_sign_in_at?: string } };
    session.user.last_sign_in_at = new Date(now - age.signedIn).toISOString();
    items.set(SESSION_KEY, JSON.stringify(session));
    items.set(ACTIVITY_KEY, String(now - age.idle));
    if (age.remembered) {
      // Read the stored value and change only `until`: it also names the GoTrue
      // session the choice was made for, and a value without it is not honoured.
      const stored = JSON.parse(items.get(REMEMBER_KEY)!) as { until: number; user: string; session: string };
      items.set(REMEMBER_KEY, JSON.stringify({ ...stored, until: now - age.signedIn + REMEMBER_ME_MS }));
    } else {
      items.delete(REMEMBER_KEY);
    }
  });
}

/** A new browser holding `state`; `beforeLoad` runs on its page before the first navigation. */
async function reopen(browser: Browser, state: StorageState, beforeLoad?: (page: Page) => Promise<void>) {
  const context = await browser.newContext({ storageState: state });
  const page = await context.newPage();
  await beforeLoad?.(page);
  await page.goto('/overview');
  return { context, page };
}

/** Kept: the overview renders, which it does only once the profile has answered. */
async function expectKept(page: Page) {
  await expect(page).toHaveURL(/\/overview/);
  await expect(page.getByText('Firmenübersicht', { exact: true }).first()).toBeVisible();
}

const isLogout = (url: string) => new URL(url).pathname.endsWith('/auth/v1/logout');

test('unticked: 59 idle minutes kept, 61 ended; ticked: hours idle kept, past 30 days ended', async ({ browser, page }) => {
  const startedAt = Date.now();
  await page.goto('/login');
  await page.getByLabel('Angemeldet bleiben').check();
  await page.locator('input[type="email"]').fill(process.env.E2E_ADMIN_EMAIL!);
  await page.locator('input[type="password"]').fill(process.env.E2E_ADMIN_PASSWORD!);
  await page.locator('form button[type="submit"]').click();
  await expect(page).toHaveURL(/\/overview/, { timeout: 30_000 });

  const signedIn = await page.context().storageState();
  const stored = signedIn.origins.flatMap(origin => origin.localStorage).find(item => item.name === REMEMBER_KEY);
  expect(stored, 'the ticked box stores a remembered end').toBeTruthy();
  const remembered = JSON.parse(stored!.value) as { until: number; user: string; session: string };
  // Thirty days from the sign-in, and not a moment more.
  expect(remembered.until - startedAt).toBeGreaterThanOrEqual(REMEMBER_ME_MS);
  expect(remembered.until - Date.now()).toBeLessThanOrEqual(REMEMBER_ME_MS);

  // 1. Unticked, signed in two hours ago, last used 59 minutes ago: kept.
  const unticked59 = await reopen(browser, aged(signedIn, { signedIn: 2 * HOUR, idle: 59 * MIN, remembered: false }));
  await expectKept(unticked59.page);
  await unticked59.context.close();

  // 2. Ticked, signed in a day ago, last used five hours ago: kept, far past the idle limit.
  const ticked5h = await reopen(browser, aged(signedIn, { signedIn: DAY, idle: 5 * HOUR, remembered: true }));
  await expectKept(ticked5h.page);
  await ticked5h.context.close();

  // 3. control: unticked, last used 61 minutes ago: ended, by a sign-out of this
  //    session only. Answered in the browser, so the session step 4 reads is alive.
  const answeredHere: string[] = [];
  const unticked61 = await reopen(
    browser,
    aged(signedIn, { signedIn: 2 * HOUR, idle: 61 * MIN, remembered: false }),
    async tab => {
      await tab.route(url => isLogout(url.href), async route => {
        answeredHere.push(route.request().url());
        await route.fulfill({ status: 204, body: '' });
      });
    },
  );
  await expect(unticked61.page).toHaveURL(/\/login$/, { timeout: 30_000 });
  expect(answeredHere.map(url => new URL(url).searchParams.get('scope'))).toEqual(['local']);
  await unticked61.context.close();

  // 4. control: ticked, signed in 30 days and a minute ago, used a minute ago:
  //    ended by the cap, however recent the activity. This sign-out reaches GoTrue.
  let logout!: Promise<Response>;
  const capped = await reopen(
    browser,
    aged(signedIn, { signedIn: REMEMBER_ME_MS + MIN, idle: MIN, remembered: true }),
    async tab => { logout = tab.waitForResponse(response => isLogout(response.url())); },
  );
  await expect(capped.page).toHaveURL(/\/login$/, { timeout: 30_000 });
  const answered = await logout;
  expect(new URL(answered.url()).searchParams.get('scope')).toBe('local');
  expect(answered.status()).toBe(204);
  await capped.context.close();
});
