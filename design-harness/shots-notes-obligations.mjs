/**
 * The panel of notes that must be in the plan, Arabic (26.12.2026), with the
 * quiet notes opened so the real-rides line shows too.
 *   node design-harness/capture.mjs --set after --batch notes-obligations --out <dir>
 */
const openAll = async page => {
  await page.locator('main button[aria-expanded]').first().click();
};

export const SHOTS = [
  { name: 'panel-ar', query: { screen: 'notes-obligations', lang: 'ar' }, act: openAll, variants: [{ width: 1100, theme: 'light' }] },
];
