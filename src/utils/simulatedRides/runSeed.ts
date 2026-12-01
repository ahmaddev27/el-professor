import { MAX_SETTINGS_SEED } from './settingsDraft';

/**
 * A fresh seed for one run of "Fahrten simulieren" (owner, 01.12.2026: the
 * system picks a different seed each time, the screen has no seed field).
 *
 * It comes from `crypto.getRandomValues`, never `Math.random` and never the
 * clock, and lands in [0, MAX_SETTINGS_SEED]: 31 of the 32 drawn bits, which is
 * exactly the range the settings validator and the database accept. The seed
 * is not reproducible from the screen on purpose; the one printed in every
 * report is the record of which numbers were used.
 */
export function drawRunSeed(): number {
  const [bits] = globalThis.crypto.getRandomValues(new Uint32Array(1));
  return (bits >>> 1) & MAX_SETTINGS_SEED;
}
