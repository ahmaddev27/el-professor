import { describe, expect, it } from 'vitest';
import { fileNamePart, periodFileName } from './fileName';

describe('file name parts', () => {
  it('cuts a long company name to 80 characters', () => {
    expect(Array.from(fileNamePart('A'.repeat(300)))).toHaveLength(80);
  });

  it('cuts between characters, so a surrogate pair stays whole', () => {
    const part = fileNamePart('😀'.repeat(100));
    expect(Array.from(part)).toHaveLength(80);
    expect(part).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });

  it('keeps a short name and the rest of the file name', () => {
    expect(periodFileName('Kassenbuch', 'Beispiel Taxi GmbH', '01.11.2026', '30.11.2026'))
      .toBe('Kassenbuch_Beispiel_Taxi_GmbH_01.11.2026_30.11.2026.pdf');
  });
});
