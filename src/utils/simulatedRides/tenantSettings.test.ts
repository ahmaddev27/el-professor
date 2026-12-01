import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SIMULATION_TENANT_SETTINGS as D,
  isKnownTimeZone,
  resolveSettings,
  settingsProblem,
  type SimulationTenantSettings,
} from './tenantSettings';

const with_ = (o: Partial<SimulationTenantSettings>): SimulationTenantSettings => ({ ...D, ...o });

describe('defaults', () => {
  it('ship the scenario features off, so an unconfigured month is unchanged', () => {
    expect(D.cancellationFeeEnabled).toBe(false);
  });

  it('carry the declared values', () => {
    expect(D).toEqual({
      timeZone: 'Europe/Berlin',
      operatingDayStartHour: 4,
      cancellationFeeEnabled: false,
      cancellationFeeCents: 600,
    });
  });

  it('are themselves valid', () => {
    expect(settingsProblem(D)).toBeNull();
  });
});

describe('settingsProblem', () => {
  it('names a cancellation fee that is not whole cents, or negative', () => {
    expect(settingsProblem(with_({ cancellationFeeCents: 600.5 }))).toBe('cancellation_fee_not_whole_cents');
    expect(settingsProblem(with_({ cancellationFeeCents: -1 }))).toBe('cancellation_fee_negative');
  });
  it('names an unknown zone', () => {
    expect(settingsProblem(with_({ timeZone: 'Not/AZone' }))).toBe('time_zone_unknown');
  });
  it.each([-1, 24, 3.5, NaN])('names cutoff hour %s', hour => {
    expect(settingsProblem(with_({ operatingDayStartHour: hour }))).toBe('operating_day_start_hour_out_of_range');
  });
  it('accepts the cutoff bounds 0 and 23', () => {
    expect(settingsProblem(with_({ operatingDayStartHour: 0 }))).toBeNull();
    expect(settingsProblem(with_({ operatingDayStartHour: 23 }))).toBeNull();
  });
  it('names a fractional cancellation fee', () => {
    expect(settingsProblem(with_({ cancellationFeeCents: 600.5 }))).toBe('cancellation_fee_not_whole_cents');
  });
  it('names a negative cancellation fee', () => {
    expect(settingsProblem(with_({ cancellationFeeCents: -1 }))).toBe('cancellation_fee_negative');
  });
});

describe('isKnownTimeZone', () => {
  it('accepts real zones', () => {
    expect(isKnownTimeZone('Europe/Berlin')).toBe(true);
    expect(isKnownTimeZone('UTC')).toBe(true);
  });
  it('rejects empty, unknown and non-string input without throwing', () => {
    expect(isKnownTimeZone('')).toBe(false);
    expect(isKnownTimeZone('   ')).toBe(false);
    expect(isKnownTimeZone('Not/AZone')).toBe(false);
    expect(isKnownTimeZone(42 as unknown as string)).toBe(false);
    expect(isKnownTimeZone(undefined as unknown as string)).toBe(false);
  });
});

describe('resolveSettings', () => {
  it('returns the defaults with no override', () => {
    expect(resolveSettings()).toEqual({ ok: true, settings: D });
  });
  it('merges a partial override over the defaults', () => {
    const r = resolveSettings({ cancellationFeeEnabled: true, cancellationFeeCents: 750 });
    expect(r).toEqual({ ok: true, settings: { ...D, cancellationFeeEnabled: true, cancellationFeeCents: 750 } });
  });
  it('refuses an invalid override as a return value', () => {
    expect(resolveSettings({ timeZone: 'Not/AZone' })).toEqual({ ok: false, problem: 'time_zone_unknown' });
    expect(resolveSettings({ cancellationFeeCents: -5 })).toEqual({ ok: false, problem: 'cancellation_fee_negative' });
  });
});
