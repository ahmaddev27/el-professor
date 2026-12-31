import { describe, expect, it } from 'vitest';
import { driverWeekdayRule, nameWord, type NamedDriverRule } from './driverAvailabilityRule';

/** Invented words; the two real rules are stored as digests and named nowhere, this file included. */
const RULES: readonly NamedDriverRule[] = [
  { days: 'weekend_only', groups: [[nameWord('muster')], [nameWord('sonntag')]] },
  { days: 'weekdays_only', groups: [[nameWord('erika')], [nameWord('buroweg'), nameWord('b roweg')]] },
];
const ruleOf = (name: string) => driverWeekdayRule(name, RULES);

describe('driverWeekdayRule', () => {
  it('follows a rule only when the name holds a word of every group', () => {
    expect(ruleOf('Muster Sonntag')).toBe('weekend_only');
    expect(ruleOf('Erika Buroweg')).toBe('weekdays_only');
    expect(ruleOf('Muster')).toBe('all_week');
    expect(ruleOf('Sonntag')).toBe('all_week');
    expect(ruleOf('Erika Sonntag')).toBe('all_week');
  });

  it('ignores case, accents, the order of the words and what stands around them', () => {
    expect(ruleOf('  SONNTAG, Muster ')).toBe('weekend_only');
    expect(ruleOf('Érika Büroweg')).toBe('weekdays_only');
    expect(ruleOf('Dr. Mustermann-Sonntagsberg')).toBe('weekend_only');
  });

  it('takes any one word of a group', () => {
    expect(ruleOf('Erika B roweg')).toBe('weekdays_only');
  });

  it('takes the first rule when a name fits both', () => {
    expect(ruleOf('Erika Buroweg Muster Sonntag')).toBe('weekend_only');
  });

  it('leaves everybody else, and an empty name, available all week', () => {
    for (const name of ['', '   ', 'Anna Beispiel', 'Must er Sonntag', 'Sonnta Muster']) expect(ruleOf(name)).toBe('all_week');
    for (const name of ['', 'Anna Beispiel', 'Muster Sonntag', 'Erika Buroweg']) expect(driverWeekdayRule(name)).toBe('all_week');
  });
});
