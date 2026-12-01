import { test, expect, type Browser, type BrowserContextOptions } from '@playwright/test';

/**
 * "Angemeldet bleiben" on staging, with one password sign-in.
 *
 * A browser restart is a new context holding the old one's storage state:
 * `localStorage` survives (the session, `lastActivity`, the remembered end) and
 * `sessionStorage` does not, which is exactly what closing a browser does.
 * Time is moved with Playwright's clock, 25 minutes ahead: past the 20-minute
 * idle rule and the 5-minute fresh-sign-in allowance, short of the access
 * token's hour, so no step here asks GoTrue for a token. The 30-day cap is not
 * waited for: the stored end is rewritten into the past, which is what the cap
 * reads (`src/lib/sessionPolicy.ts`; the policy tests move `now` instead).
 *
 * Order matters, because the steps share one session: a policy sign-out ends
 * that session on the server too (scope `local`, this session only), so the
 * kept case runs first and the two that end it after.
 */

const LATER = 25 * 60 * 1000;
const REMEMBER_KEY = 'el-professor.remember-until';

type StorageState = Exclude<BrowserContextOptions['storageState'], string | undefined>;

/** The storage state with this origin's `localStorage` changed by `edit`. */
function withLocalStorage(state: StorageState, edit: (items: Map<string, string>) => void): StorageState {
  return {
    ...state,
    origins: state.origins.map(origin => {
      const items = new Map(origin.localStorage.map(({ name, value }) => [name, value]));
      edit(items);
      return { ...origin, localStorage: [...items].map(([name, value]) => ({ name, value })) };
    }),
  };
}

async function reopenLater(browser: Browser, state: StorageState, startedAt: number) {
  const context = await browser.newContext({ storageState: state });
  const page = await context.newPage();
  await page.clock.install({ time: startedAt + LATER });
  await page.goto('/overview');
  return { context, page };
}

test('a remembered session survives a browser restart and 25 idle minutes; the cap and the unticked box still end it', async ({ browser, page }) => {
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
  const remembered = JSON.parse(stored!.value) as { until: number; user: string };
  expect(remembered.until - startedAt).toBeGreaterThan(29 * 24 * 60 * 60 * 1000);

  // 1. Remembered, 25 minutes later in a new browser: still signed in.
  const kept = await reopenLater(browser, signedIn, startedAt);
  await expect(kept.page).toHaveURL(/\/overview/);
  // The overview renders only once the profile has answered, and the rule is
  // asked again with it before the spinner goes, so this is the final answer.
  await expect(kept.page.getByText('Firmenübersicht', { exact: true }).first()).toBeVisible();
  await kept.context.close();

  // 2. control: the same storage without the remembered end is today's 20-minute rule.
  const unticked = await reopenLater(browser, withLocalStorage(signedIn, items => items.delete(REMEMBER_KEY)), startedAt);
  await expect(unticked.page).toHaveURL(/\/login$/, { timeout: 30_000 });
  await unticked.context.close();

  // 3. Past the 30 days: ended, however recent the activity.
  const lapsed = withLocalStorage(signedIn, items => {
    items.set(REMEMBER_KEY, JSON.stringify({ ...remembered, until: startedAt - 1000 }));
    items.set('lastActivity', String(startedAt + LATER - 1000));
  });
  const capped = await reopenLater(browser, lapsed, startedAt);
  await expect(capped.page).toHaveURL(/\/login$/, { timeout: 30_000 });
  await capped.context.close();
});
