import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The simulator locates its fixed rides' addresses whatever the Fahrtanalyse's `travel_estimator`
 * switch says (29.12.2026). Until then the page asked the Fahrtanalyse's locator, which is null while
 * that switch is off, so on a stack with it off no fixed ride was located and every one stood alone.
 */
const page = readFileSync(join(__dirname, 'SimulatedRidesPage.tsx'), 'utf8');

describe('the simulator page\'s fixed-ride locator', () => {
  it('is the one not behind the Fahrtanalyse\'s switch', () => {
    expect(page).toMatch(/const addressLocator = useFixedRideLocator\(\);/);
    expect(page).not.toMatch(/useAppAddressLocator\(\)/);
  });

  it('is the one handed to the fixed rides\' locating', () => {
    expect(page).toMatch(/locateFixedAddresses\([^)]*\), addressLocator\)/);
  });
});
