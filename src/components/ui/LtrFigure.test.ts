import { createElement } from 'react';
import { create } from 'react-test-renderer';
import { describe, expect, it } from 'vitest';
import { translate } from '../../i18n';
import { LtrFigure } from './LtrFigure';
import { ltrFigureText } from './ltrFigureText';

/**
 * Panel r2, item 13 (03.12.2026): in Arabic an amount drew as "€ 119,00",
 * because the euro sign after a German figure is a neutral the right-to-left
 * line claims. The figure is kept German and isolated left to right, as an
 * element on screen and as LRI…PDI inside a translated sentence.
 */
describe('LtrFigure', () => {
  it('wraps the figure in a left-to-right isolate and leaves its text alone', () => {
    const tree = create(createElement(LtrFigure, { className: 'tabular-nums', children: '119,00 €' }));
    const json = tree.toJSON() as { type: string; props: Record<string, unknown>; children: string[] };
    expect(json.type).toBe('bdi');
    expect(json.props.dir).toBe('ltr');
    expect(json.props.className).toBe('tabular-nums');
    expect(json.children).toEqual(['119,00 €']);
  });

  it('isolates a figure for a sentence with LRI and PDI, and changes nothing inside it', () => {
    expect(ltrFigureText('119,00 €')).toBe('\u2066119,00 €\u2069');
  });

  it('the Arabic panel sentences with a literal euro or percent sign keep it inside the isolate', () => {
    expect(translate('ar', 'bill.pricePerMonth', { price: '119,00' })).toBe('\u2066119,00 €\u2069/شهر');
    const monthly = translate('ar', 'admin.settings.exampleMonthly', { amount: '1.234,00', percent: '10' });
    expect(monthly).toContain('\u20661.234,00 €\u2069');
    expect(monthly).toContain('\u206610 %\u2069');
    expect(translate('ar', 'admin.settings.exampleYearly', { amount: '9,00' })).toContain('\u20669,00 €\u2069');
    expect(translate('ar', 'admin.settings.exampleFirstMonth', { amount: '200,00' })).toContain('\u2066200,00 €\u2069');
    // German and English carry no isolate.
    expect(translate('de', 'bill.pricePerMonth', { price: '119,00' })).not.toMatch(/[\u2066-\u2069]/);
    expect(translate('en', 'bill.pricePerMonth', { price: '119,00' })).not.toMatch(/[\u2066-\u2069]/);
  });
});
