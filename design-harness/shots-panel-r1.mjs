/**
 * Panel r1 (02.12.2026): the platform panel reorganised, in the production
 * AdminLayout, as an `owner` (the R4 fixtures, design-harness/r4/fixtures.ts).
 * An after set only, for the record: the owner judges it live on staging.
 *
 *   HARNESS_PLAYWRIGHT=… HARNESS_CHANNEL= node design-harness/capture.mjs --set after --batch panel-r1 --out Docs/design
 *
 * Every page at a laptop and at a 375 px touch phone, both light; the home also
 * dark, and in Arabic, because the grouped navigation is the part most likely
 * to read wrongly right to left.
 */

const clickTab = name => page => page.locator('[role="tab"]').filter({ hasText: name }).first().click();

const BOTH = [{ width: 1280, theme: 'light' }, { width: 375, theme: 'light' }];

export const SHOTS = [
  { name: 'home', query: { screen: 'r4-dashboard' }, variants: [...BOTH, { width: 1280, theme: 'dark' }] },
  { name: 'home-ar', query: { screen: 'r4-dashboard', lang: 'ar' }, variants: [{ width: 1280, theme: 'light' }, { width: 375, theme: 'light' }] },
  { name: 'freigaben', query: { screen: 'r4-approvals' }, variants: BOTH },
  { name: 'codes', query: { screen: 'r4-codes' }, variants: BOTH },
  { name: 'codes-rabatt', query: { screen: 'r4-codes' }, act: clickTab(/^Rabattcodes/), variants: [{ width: 1280, theme: 'light' }] },
  { name: 'unternehmen', query: { screen: 'r4-companies' }, variants: BOTH },
  { name: 'firma-uebersicht', query: { screen: 'r4-company' }, variants: BOTH },
  { name: 'firma-abo', query: { screen: 'r4-company', tab: 'billing' }, variants: BOTH },
  { name: 'firma-benutzer', query: { screen: 'r4-company', tab: 'users' }, variants: BOTH },
  { name: 'firma-module', query: { screen: 'r4-company', tab: 'modules' }, variants: BOTH },
  { name: 'firma-protokoll', query: { screen: 'r4-company', tab: 'audit' }, variants: BOTH },
  { name: 'firma-aktionen', query: { screen: 'r4-company', tab: 'actions' }, variants: BOTH },
];
