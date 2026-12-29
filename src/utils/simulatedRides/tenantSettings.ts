import { SOURCE_TIME_ZONE } from '../fahrtenbuchImportParser';
import type { MonthlyHourTargets } from './monthlyHourTargets';

/**
 * The per-tenant settings of the simulation scenario (external audit round 3,
 * sections 2, 3 and 4). Every one of them is a setting because the audit asked
 * for one; none of them reaches a ledger table, a payroll figure or a
 * statutory document.
 *
 * ## Why this object exists at all, and what it deliberately is not
 *
 * `src/utils/simulatedRides/` writes a **generated** month: a file marked
 * SIMULIERT in four places and never imported: since 01.12.2026 the database
 * refuses a simulated import (20261201130000). The audit's sections 3 and 4 ask
 * for a cancellation fee and a monthly revenue share, and an earlier version
 * also generated declined orders (removed 01.12.2026, at the owner's word).
 * The settings are **scenario features** of the simulation only: none is a
 * column on `fahrtenbuch_trips` or a new `trip_status`, and none changes a
 * figure any existing screen or document shows. The section-4 share had a
 * switch here too; it went with the share itself (29.11.2026, see the end of
 * the interface).
 */
export interface SimulationTenantSettings {
  /** Explicit monthly worked-hour targets entered per driver on the simulation page. */
  monthlyHoursByDriver?: Readonly<Record<string, number>>;
  /** Optional monthly premium-hour targets for the generated Fahrtenbuch. */
  monthlyHourTargets?: MonthlyHourTargets;
  // ── Section 2: the period ────────────────────────────────────────────────
  /**
   * The zone the generated wall-clock times are read in. It defaults to
   * `SOURCE_TIME_ZONE` and every shipped caller leaves it there.
   *
   * **It is a setting of the simulation only.** `Europe/Berlin` is a constant
   * in some thirty source files and eighteen migrations, and the payroll code
   * walks local calendar days — night, Sunday and holiday classification all
   * depend on the zone. Threading a tenant zone into *those* would move
   * Lohnart buckets and the two holiday tables, which is a change to a
   * statutory document and is not made here. What this zone reaches is the
   * generator's own clock arithmetic and nothing else.
   */
  timeZone: string;
  /**
   * The hour a working day starts, for dating a ride. 4 is the Uber export's
   * rule and the shift recommendation's.
   *
   * The repository holds four different cuts of "operating day" (04:00 in the
   * simulation's own clock, 04:00 settable but unstored in the shift
   * recommendation, 04:00 for the Uber day, 00:00 in the planning phases) and
   * the only stored one is per plan, not per company. This value is the
   * simulation's, passed as an argument, so the generated month says which cut
   * built it instead of leaving it to a constant.
   */
  operatingDayStartHour: number;

  // ── Cancellations (round 6) ─────────────────────────────────────────────
  /**
   * Whether a CANCELLED ride earns a cancellation fee. A company setting, and
   * off unless the company says so: the round-3 audit was explicit that no fee
   * is charged on a cancellation by default. A cancelled ride stays in the
   * Fahrtenbuch report either way, with its financial status on its row.
   */
  cancellationFeeEnabled: boolean;
  /** The cancellation fee, in **integer cents**. 6,00 EUR in the audited scenario. */
  cancellationFeeCents: number;

  // ── Section 4: the share ────────────────────────────────────────────────
  // No field here (29.11.2026). The section-4 share on the simulated fares, a
  // seeded 30 to 33 % with its own basis switches, is gone from the calendar
  // month, the only caller. The one share left is D1's: the company setting
  // (`company_simulation_settings`, read as `FullMonthInput.shareSetting`) on
  // the imported Uber `umsatz`, computed in `reconciliation.ts`.
}

export const DEFAULT_SIMULATION_TENANT_SETTINGS: SimulationTenantSettings = {
  timeZone: SOURCE_TIME_ZONE,
  operatingDayStartHour: 4,
  cancellationFeeEnabled: false,
  cancellationFeeCents: 600,
};

/** A reason a settings object is refused. One code per rule, stable. */
export type SettingsProblem =
  | 'time_zone_unknown'
  | 'operating_day_start_hour_out_of_range'
  | 'cancellation_fee_not_whole_cents'
  | 'cancellation_fee_negative';

/**
 * The first rule a settings object breaks, or null.
 *
 * Validated at the boundary rather than trusted: a fee that is not whole cents
 * makes every later integer-cent sum a float, and an unknown zone makes
 * `Intl.DateTimeFormat` throw deep inside the clock arithmetic where the
 * failure reads as a generator bug.
 */
export function settingsProblem(s: SimulationTenantSettings): SettingsProblem | null {
  if (!isKnownTimeZone(s.timeZone)) return 'time_zone_unknown';
  if (!Number.isInteger(s.operatingDayStartHour) || s.operatingDayStartHour < 0 || s.operatingDayStartHour > 23) {
    return 'operating_day_start_hour_out_of_range';
  }
  if (!Number.isInteger(s.cancellationFeeCents)) return 'cancellation_fee_not_whole_cents';
  if (s.cancellationFeeCents < 0) return 'cancellation_fee_negative';
  return null;
}

/** True when `Intl` can resolve the name. The one place the zone is checked. */
export function isKnownTimeZone(zone: string): boolean {
  if (typeof zone !== 'string' || zone.trim() === '') return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** Settings with the defaults filled in, refusing an override that breaks a rule. */
export function resolveSettings(
  overrides?: Partial<SimulationTenantSettings>,
): { ok: true; settings: SimulationTenantSettings } | { ok: false; problem: SettingsProblem } {
  const settings: SimulationTenantSettings = { ...DEFAULT_SIMULATION_TENANT_SETTINGS, ...overrides };
  const problem = settingsProblem(settings);
  return problem ? { ok: false, problem } : { ok: true, settings };
}
