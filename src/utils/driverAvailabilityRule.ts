import { fnv1a32 } from './simulatedRides/hash';

/**
 * Which weekdays the Transfer Analysis takes a driver to be available on.
 *
 * The days of two drivers are fixed here and matched by words of the name. The words stand as length
 * and digest because this repository is public, and a person's name and working days do not belong in
 * it. That keeps them out of the text and out of a search. It is no secret: the words are short, so
 * trying every combination of letters finds them again.
 *
 * The match is `includes()`, not equality, and knows no company: any name that holds the words follows
 * the rule. The first rule that fits wins.
 */
export type DriverWeekdayRule = 'weekend_only' | 'weekdays_only' | 'all_week';

export interface NameWord {
  length: number;
  digest: number;
}

export interface NamedDriverRule {
  days: DriverWeekdayRule;
  /** The name must hold one word of every group. */
  groups: readonly (readonly NameWord[])[];
}

/** How a rule stores a word: `word` in lower case and without accents, as the name is compared. */
export const nameWord = (word: string): NameWord => ({ length: word.length, digest: fnv1a32(word) });

const NAMED_DRIVER_RULES: readonly NamedDriverRule[] = [
  { days: 'weekend_only', groups: [[{ length: 5, digest: 0x33962cf2 }], [{ length: 6, digest: 0x550b88dd }]] },
  {
    days: 'weekdays_only',
    // The second name is also written with a gap where a letter was lost.
    groups: [[{ length: 4, digest: 0xe7a4fc6b }], [{ length: 7, digest: 0xdf4ac8ad }, { length: 7, digest: 0x602677d8 }]],
  },
];

const withoutAccents = (name: string): string =>
  name.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();

function holdsWord(name: string, word: NameWord): boolean {
  for (let start = 0; start + word.length <= name.length; start++) {
    if (fnv1a32(name.slice(start, start + word.length)) === word.digest) return true;
  }
  return false;
}

export function driverWeekdayRule(
  driverName: string,
  rules: readonly NamedDriverRule[] = NAMED_DRIVER_RULES,
): DriverWeekdayRule {
  const name = withoutAccents(driverName);
  const rule = rules.find(({ groups }) => groups.every(words => words.some(word => holdsWord(name, word))));
  return rule?.days ?? 'all_week';
}
