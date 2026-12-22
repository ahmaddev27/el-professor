import { describe, expect, it } from 'vitest';
import {
  isDocumentedUnruledWord, parseUnknownStatusDetail, pulledCancellationLabelKey, uberTripsOutcomeTone,
} from './uberTripsOutcomeLabels';

describe('parseUnknownStatusDetail', () => {
  it('reads <count>|<word>', () => {
    expect(parseUnknownStatusDetail('2|reserved')).toEqual({ count: 2, word: 'reserved' });
    expect(parseUnknownStatusDetail('123456|x')).toEqual({ count: 123456, word: 'x' });
  });

  it('refuses everything else', () => {
    for (const bad of [null, undefined, '', '|reserved', '2|', '0|x', '02|x', 'x|reserved', '2.5|x', '-1|x',
      '1234567|x', '2|a|b', '2 |x', `2|${'y'.repeat(65)}`]) {
      expect(parseUnknownStatusDetail(bad), String(bad)).toBeNull();
    }
  });

  it('a word of exactly 64 code points is read, counted in code points', () => {
    expect(parseUnknownStatusDetail(`1|${'\u{1F600}'.repeat(64)}`)).not.toBeNull();
    expect(parseUnknownStatusDetail(`1|${'\u{1F600}'.repeat(65)}`)).toBeNull();
  });
});

describe('the documented words and the tone', () => {
  it('names the two documented words and nothing else', () => {
    for (const w of ['payment_failed', 'reserved']) {
      expect(isDocumentedUnruledWord(w), w).toBe(true);
    }
    // The three failed/split words are ruled now (20261222120000), so they are no longer documented-but-unruled.
    for (const w of ['delivery_failed', 'fare_split', 'failed', 'refunded', 'completed', 'rider_cancelled', 'Reserved', '']) {
      expect(isDocumentedUnruledWord(w), w).toBe(false);
    }
  });

  it('a held day is a caution, not a failure', () => {
    expect(uberTripsOutcomeTone('unknown_status')).toBe('caution');
    expect(uberTripsOutcomeTone('failed')).toBe('critical');
  });
});

describe('pulledCancellationLabelKey', () => {
  const raw = (word: unknown) => ({ is_canceled: true, raw_data_json: { uber_trip_status: word } });

  it('says who cancelled', () => {
    expect(pulledCancellationLabelKey(raw('rider_cancelled'))).toBe('imp.trips.status.canceledByRider');
    expect(pulledCancellationLabelKey(raw('driver_cancelled'))).toBe('imp.trips.status.canceledByDriver');
  });

  it('says nothing for a trip that is not cancelled, an upload or another word', () => {
    expect(pulledCancellationLabelKey({ is_canceled: false, raw_data_json: { uber_trip_status: 'rider_cancelled' } })).toBeNull();
    expect(pulledCancellationLabelKey({ is_canceled: true, raw_data_json: {} })).toBeNull();
    expect(pulledCancellationLabelKey({ is_canceled: true, raw_data_json: null })).toBeNull();
    expect(pulledCancellationLabelKey({ is_canceled: true })).toBeNull();
    expect(pulledCancellationLabelKey(raw('completed'))).toBeNull();
    expect(pulledCancellationLabelKey(raw('canceled'))).toBeNull();
  });
});
