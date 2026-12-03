/**
 * Panel r2 (03.12.2026): the tidy after the 03.12 audit, in the production
 * AdminLayout, as an `owner` (the R4 fixtures, design-harness/r4/fixtures.ts).
 * An after set only, for the record.
 *
 *   HARNESS_PLAYWRIGHT=… HARNESS_CHANNEL= node design-harness/capture.mjs --set after --batch panel-r2 --out Docs/design
 *
 * The screens the brief lists, at a laptop and at a 375 px touch phone. The
 * Arabic home also prints, for every text holding a euro sign, whether the sign
 * is drawn on the digits' left (item 13: it was, "€ 119,00"; the line reads
 * `ARABIC-MONEY` in the run's output).
 */

const clickTab = name => page => page.locator('[role="tab"]').filter({ hasText: name }).first().click();
const clickButton = name => page => page.getByRole('button', { name }).first().click();

const arabicMoney = async page => {
  const found = await page.evaluate(() => {
    const out = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const text = node.nodeValue;
      const euro = text.indexOf('€');
      const digit = text.search(/\d/);
      if (euro < 0 || digit < 0) continue;
      const at = index => {
        const range = document.createRange();
        range.setStart(node, index);
        range.setEnd(node, index + 1);
        return range.getBoundingClientRect().x;
      };
      out.push({ text, euroLeftOfDigits: at(euro) < at(digit) });
    }
    return out;
  });
  const wrong = found.filter(entry => entry.euroLeftOfDigits).length;
  console.log(`ARABIC-MONEY ${found.length} figures, ${wrong} drawn with the euro sign on the left`);
};

const BOTH = [{ width: 1280, theme: 'light' }, { width: 375, theme: 'light' }];

export const SHOTS = [
  { name: 'unternehmen', query: { screen: 'r4-companies' }, variants: BOTH },
  { name: 'firma-aktionen', query: { screen: 'r4-company', tab: 'actions' }, variants: BOTH },
  { name: 'freigaben', query: { screen: 'r4-approvals' }, variants: BOTH },
  { name: 'codes-aktivierung', query: { screen: 'r4-codes' }, variants: BOTH },
  { name: 'codes-empfehlung', query: { screen: 'r4-codes' }, act: clickTab(/^Empfehlungscodes/), variants: BOTH },
  { name: 'abos', query: { screen: 'r4-billing' }, act: clickButton(/^Abonnements/), variants: BOTH },
  { name: 'home-ar', query: { screen: 'r4-dashboard', lang: 'ar' }, act: arabicMoney, variants: BOTH },
];
