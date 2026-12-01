/**
 * Arrows in Arabic (owner, 01.12.2026: "fix ALL the arrows"), every shot lang=ar,
 * at 1440 and 375 (touch).
 *
 *   node design-harness/capture.mjs --set after --batch rtl-arrows --out <dir>
 *
 * The generator's two back links, the landing page's mock alert, the platform
 * dashboard's "show all companies" link (a ninth company, `many=1`) and one
 * transition sentence: the toast after the first company's billing cycle is
 * switched to yearly ("{name} ← سنوي").
 */
const AR = { lang: 'ar' };
const VARIANTS = [{ width: 1440, theme: 'light' }, { width: 375, theme: 'light' }];

const switchFirstCycleToYearly = async page => {
  await page.locator('main select:has(option[value="yearly"])').first().selectOption('yearly');
  await page.locator('[role="status"], [role="alert"]').filter({ hasText: '←' }).first().waitFor({ timeout: 10_000 });
};

export const SHOTS = [
  { name: 'ar-arrows-sim-back', query: { screen: 'arrows-sim-back', ...AR }, variants: VARIANTS },
  { name: 'ar-arrows-sim-fahrtenbuch', query: { screen: 'arrows-sim-fahrtenbuch', ...AR }, variants: VARIANTS },
  { name: 'ar-arrows-landing', query: { screen: 'arrows-landing', ...AR }, variants: VARIANTS },
  { name: 'ar-arrows-dashboard-show-all', query: { screen: 'r4-dashboard', many: '1', ...AR }, variants: VARIANTS },
  {
    name: 'ar-arrows-transition-toast', query: { screen: 'r4-dashboard', ...AR },
    act: switchFirstCycleToYearly, dialog: true, variants: VARIANTS,
  },
];
