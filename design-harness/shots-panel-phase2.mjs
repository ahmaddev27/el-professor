/**
 * Panel phase 2 (03.12.2026): what the platform sees of Reidey and the Uber
 * pull, in the production AdminLayout on the R4 fixtures (r4/fixtures.ts
 * answers the four operations read models). An after set only.
 *
 *   HARNESS_PLAYWRIGHT=… HARNESS_CHANNEL= node design-harness/capture.mjs --set after --batch panel-phase2 --out Docs/design
 *
 * Heute as an owner (the four cards and "Reidey verbunden") and as `billing`
 * (no business.read: none of them, and nothing asked); the company page's
 * Übersicht with its "Reidey & Uber" card, and its Aktionen tab. Each at a
 * laptop and at a 375 px touch phone, light.
 */

const BOTH = [{ width: 1280, theme: 'light' }, { width: 375, theme: 'light' }];

export const SHOTS = [
  { name: 'heute-owner', query: { screen: 'r4-dashboard' }, variants: BOTH },
  { name: 'heute-billing', query: { screen: 'r4-dashboard', panelRole: 'billing' }, variants: BOTH },
  { name: 'firma-uebersicht', query: { screen: 'r4-company' }, variants: BOTH },
  { name: 'firma-aktionen', query: { screen: 'r4-company', tab: 'actions' }, variants: BOTH },
];
