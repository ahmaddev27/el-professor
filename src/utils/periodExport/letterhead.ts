import { emailLine, vatLine } from './text';
import type { Letterhead } from './types';

/** The lines under the company's name; what is missing is not printed. */
export const letterheadLines = (head: Letterhead): string[] => [
  head.streetLine,
  head.cityLine,
  head.email ? emailLine(head.email) : null,
  head.vatId ? vatLine(head.vatId) : null,
].filter((line): line is string => !!line);
