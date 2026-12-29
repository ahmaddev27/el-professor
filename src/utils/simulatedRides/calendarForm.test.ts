import { describe, expect, it } from 'vitest';
import { DEFAULT_CALENDAR_FORM, parseCalendarForm, type CalendarForm } from './calendarForm';

const form = (patch: Partial<CalendarForm> = {}): CalendarForm => ({ ...DEFAULT_CALENDAR_FORM, ...patch });

describe('parseCalendarForm', () => {
  it('reads the scenario defaults: a 6,00 cancellation fee, and no share switch', () => {
    expect(parseCalendarForm(form())).toEqual({
      ok: true,
      shiftsPerVehicleDay: 3,
      options: { repositioningMarginSeconds: 60, repositioningMarginPercent: 15 },
      settings: {
        timeZone: 'Europe/Berlin', operatingDayStartHour: 0,
        cancellationFeeEnabled: true, cancellationFeeCents: 600,
      },
    });
  });

  it('keeps optional premium targets absent when all fields are blank', () => {
    const result = parseCalendarForm(form());
    expect(result.ok && result.settings.monthlyHourTargets).toBeUndefined();
  });

  it('parses decimal premium targets only when the operator opts in', () => {
    const result = parseCalendarForm({ ...form(), night23To00And04To06Hours: '12,5', holidayHours: '2' });
    expect(result.ok && result.settings.monthlyHourTargets).toEqual({
      night23To00And04To06: 12.5, night00To04: 0, sunday: 0, holiday: 2,
    });
  });

  it('parses monthly hours saved for individual drivers', () => {
    const result = parseCalendarForm(form({ monthlyHoursByDriver: { driverA: '160', driverB: '120,5' } }));
    expect(result.ok && result.settings.monthlyHoursByDriver).toEqual({ driverA: 160, driverB: 120.5 });
  });

  it('reads the safety margin, and refuses one out of range', () => {
    expect(parseCalendarForm(form({ marginSeconds: '0', marginPercent: '0' })))
      .toMatchObject({ ok: true, options: { repositioningMarginSeconds: 0, repositioningMarginPercent: 0 } });
    expect(parseCalendarForm(form({ marginSeconds: '901' }))).toEqual({ ok: false, field: 'marginSeconds' });
    expect(parseCalendarForm(form({ marginPercent: '101' }))).toEqual({ ok: false, field: 'marginPercent' });
    expect(parseCalendarForm(form({ marginSeconds: '1,5' }))).toEqual({ ok: false, field: 'marginSeconds' });
    expect(parseCalendarForm(form({ cancellationFee: 'sechs' }))).toEqual({ ok: false, field: 'cancellationFee' });
  });

  it('reads a fee in whole cents, comma or dot', () => {
    expect(parseCalendarForm(form({ cancellationFee: '7,50' }))).toMatchObject({ settings: { cancellationFeeCents: 750 } });
    expect(parseCalendarForm(form({ cancellationFee: '7.5' }))).toMatchObject({ settings: { cancellationFeeCents: 750 } });
  });

  it.each([
    ['a fraction of a cent', { cancellationFee: '6,005' }, 'cancellationFee'],
    ['a fee that is no amount', { cancellationFee: 'sechs' }, 'cancellationFee'],
    ['a negative fee', { cancellationFee: '-6,00' }, 'cancellationFee'],
    ['an unknown zone', { timeZone: 'Mars/Olympus' }, 'timeZone'],
    ['an empty zone', { timeZone: '  ' }, 'timeZone'],
    ['hour 24', { operatingDayStartHour: '24' }, 'operatingDayStartHour'],
    ['a non-numeric hour', { operatingDayStartHour: 'vier' }, 'operatingDayStartHour'],
    ['no shifts', { shiftsPerVehicleDay: '0' }, 'shiftsPerVehicleDay'],
    ['four shifts', { shiftsPerVehicleDay: '4' }, 'shiftsPerVehicleDay'],
  ] as const)('refuses %s and names the field', (_name, patch, field) => {
    expect(parseCalendarForm(form(patch))).toEqual({ ok: false, field });
  });

  it('accepts hour 0 and 23, and three shifts', () => {
    expect(parseCalendarForm(form({ operatingDayStartHour: '0', shiftsPerVehicleDay: '3' }))).toMatchObject({ ok: true, shiftsPerVehicleDay: 3, settings: { operatingDayStartHour: 0 } });
    expect(parseCalendarForm(form({ operatingDayStartHour: '23' }))).toMatchObject({ ok: true, settings: { operatingDayStartHour: 23 } });
  });
});
