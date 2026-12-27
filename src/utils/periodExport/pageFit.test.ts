import { describe, expect, it } from 'vitest';
import { PLAIN, fitPage, type Measured, type PageFit } from './pageFit';

/** Invented measures: a document of `rows` rows whose height grows with the type as `heightAt` says. */
const doc = (heightAt: (scale: number) => number, rows = 4, more: (fit: PageFit) => Partial<Measured> = () => ({})) =>
  (fit: PageFit): Measured => ({ height: heightAt(fit.scale), rows, lines: [1, 1, 2], whole: true, ...more(fit) });

/** What the page holds once the fit is drawn: the room above, the document, the room below. */
const drawn = (available: number, measure: (fit: PageFit) => Measured) => {
  const { fit, offset } = fitPage(available, measure);
  const { height, rows } = measure({ ...fit, air: 0 });
  return { fit, offset, used: offset + height + fit.air * rows, below: available - (offset + height + fit.air * rows) };
};

describe('fitPage: how a short document uses its page', () => {
  it('draws a document that needs more than the page as a full page, with no offset', () => {
    const tried: number[] = [];
    const result = fitPage(100, fit => { tried.push(fit.scale); return doc(() => 140)(fit); });
    expect(result).toEqual({ fit: PLAIN, offset: 0 });
    expect(tried).toEqual([1]);
  });

  it('takes the largest size that fits', () => {
    expect(fitPage(100, doc(scale => 40 * scale)).fit.scale).toBe(1.25);
    // 80 mm at full size: 1.25 and 1.2 need 100 and 96 mm, 1.15 needs 92.
    expect(fitPage(95, doc(scale => 80 * scale)).fit.scale).toBe(1.15);
  });

  it('skips a size that cuts a word or gives a cell more lines than it has on a full page', () => {
    const cuts = doc(scale => 40 * scale, 4, fit => ({ whole: fit.scale !== 1.25 }));
    expect(fitPage(100, cuts).fit.scale).toBe(1.2);
    const wraps = doc(scale => 40 * scale, 4, fit => ({ lines: fit.scale >= 1.15 ? [1, 2, 2] : [1, 1, 2] }));
    expect(fitPage(100, wraps).fit.scale).toBe(1.1);
    const none = doc(scale => 40 * scale, 4, fit => ({ whole: fit.scale === 1 }));
    expect(fitPage(100, none).fit.scale).toBe(1);
  });

  it('makes the rows at most 6 mm taller', () => {
    expect(fitPage(100, doc(() => 20, 2)).fit.air).toBe(6);
    // 99,9 mm of room, 60 mm of document, 10 rows: 3,99 mm each, and nothing is left over.
    const tight = fitPage(100, doc(scale => (scale === 1 ? 60 : 200), 10));
    expect(tight.fit.air).toBeCloseTo(3.99, 10);
    expect(tight.offset).toBeCloseTo(0, 10);
  });

  it('leaves the same room above and below the document', () => {
    const { offset, below } = drawn(100, doc(() => 20, 2));
    expect(offset).toBeGreaterThan(10);
    // The 0,1 mm kept free sits under the room that is split.
    expect(below - 0.1).toBeCloseTo(offset, 10);
  });

  it('never draws a document that only just fits higher than the room, the 0,1 mm slack kept', () => {
    for (const height of [99.8, 99.85, 99.9]) {
      const { fit, used } = drawn(100, doc(scale => height * scale));
      expect(used, `height ${height}`).toBeLessThanOrEqual(100 - 0.1 + 1e-9);
      expect(fit.scale, `height ${height}`).toBe(1);
    }
    // Inside the slack it does not count as fitting: it is drawn as a full page would draw it.
    for (const height of [99.95, 100]) expect(fitPage(100, doc(() => height))).toEqual({ fit: PLAIN, offset: 0 });
  });

  it('gives a page of no row no taller rows and no NaN', () => {
    const result = fitPage(100, doc(() => 20, 0));
    expect(result.fit.air).toBe(0);
    expect(Number.isFinite(result.offset)).toBe(true);
  });
});
