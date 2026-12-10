/**
 * Finale Dokumente erstellen – modal for V1 planning finalization.
 *
 * Flow:
 *  1. Run pre-flight consistency checks against live DB data.
 *  2. If all checks pass, generate Fahrtenbuch XLSX + per-driver Stundennachweis
 *     summaries from the same data snapshot (same DB read).
 *  3. Persist a planning_finalizations record so stale detection works later.
 *  4. Trigger browser downloads for Fahrtenbuch XLSX.
 *  5. Expose download buttons for each Stundennachweis (PDF via existing util).
 *
 * Read-only from the trip perspective — no writes to fahrtenbuch_trips.
 * Only write: one INSERT into planning_finalizations.
 */

import { importsAreSimulated } from '../utils/simulatedRides/importMarker';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  FileSpreadsheet,
  FileText,
  Loader2,
  Lock,
  Sparkles,
  Users,
  X,
} from 'lucide-react';
import { supabase } from '../lib/supabase';
import { exportAppliedRunXlsx, type AppliedRunSummary } from '../utils/monatsplanungXlsxExport';
import {
  exportStundennachweisAsPdf,
  type PdfDayRow,
  type PdfTotals,
} from '../utils/stundennachweisPdfExport';
import {
  resolveActualRideWindow,
  fmtAbsDateTime,
  fmtAbsTime,
  fmtAbsDate,
} from '../utils/planningQualityChecks';
import MonatsplanungStundennachweisPreview from './MonatsplanungStundennachweisPreview';
import { useTranslation } from '../contexts/LanguageContext';
import type { TranslationKey } from '../i18n';
import { assessDay, formatShiftDuration, type DayWindow } from '../utils/shiftDayLimits';
import { Alert, Button } from './ui';
import { splitAtLocalMidnight } from '../utils/localDayWindow';
import { buildDriverDayRows, bundeslandFromSettingsRead, classifyPiece, emptyPremium, type FinPiece } from '../utils/finalizePdfRows';

// ── Types ──────────────────────────────────────────────────────────────────

const DEFAULT_CAR_SWITCH_GAP_MINUTES = 30;

interface Props {
  run: AppliedRunSummary;
  companyId: string;
  userId: string | undefined;
  onClose: () => void;
  /** Called after successful finalization so parent can reload and mark stale. */
  onFinalized: (finalizationId: string) => void;
}

/**
 * Stable, language-independent identity of a pre-flight check.
 *
 * The check name used to be its own identity: it was pushed as `label`, matched
 * with `===` in the blocked banner, and used to index `CHECK_SUGGESTIONS`.
 * Translating the name would have made those lookups miss silently, and a check
 * whose suggestions or banner text disappear is a check that stops protecting.
 * The id carries identity; the name is only ever rendered, via `CHECK_LABEL_KEYS`.
 */
type CheckId =
  | 'runPresent'
  | 'runStatus'
  | 'tripCount'
  | 'noDuplicateTrips'
  | 'driverAssigned'
  | 'blockIdPresent'
  | 'timesPresent'
  | 'shiftCompression'
  | 'vehicleSwitchGap'
  | 'driverOverlap'
  | 'vehicleOverlap'
  | 'stundennachweisCoverage'
  | 'stundennachweisPreview';

interface CheckResult {
  id: CheckId;
  ok: boolean;
  detail: string;
}

interface DriverSummary {
  id: string;
  name: string;
  trips: number;
  blocks: number;
  workMinutes: number;
  nightMinutes: number;
  sundayMinutes: number;
  expectedBrutto: number | null;
  /** Per-driver PDF rows built from the finalized snapshot. Available in-session only. */
  pdfData?: { rows: PdfDayRow[]; totals: PdfTotals };
}

interface FinalSnapshot {
  totalTrips: number;
  driverCount: number;
  drivers: DriverSummary[];
  driverSummaryJson: Record<string, unknown>;
}

// ── Helpers ────────────────────────────────────────────────────────────────

function formatError(err: unknown): string {
  if (!err) return '';
  if (typeof err === 'string') return err;
  if (err instanceof Error) return err.message;
  if (typeof err === 'object') {
    const o = err as Record<string, unknown>;
    const parts: string[] = [];
    if (o['message']) parts.push(`Message: ${o['message']}`);
    if (o['details']) parts.push(`Details: ${o['details']}`);
    if (o['code']) parts.push(`Code: ${o['code']}`);
    if (o['hint']) parts.push(`Hint: ${o['hint']}`);
    if (parts.length > 0) return parts.join('\n');
    try { return JSON.stringify(err, null, 2); } catch { return String(err); }
  }
  return String(err);
}

/**
 * Month names for the generated Stundennachweis PDF and its filename. These
 * reach the Steuerberater on a statutory document, so they stay German in both
 * UI languages — the on-screen month uses `MONTH_KEYS` instead.
 */
const MONTHS_DE = [
  'Januar', 'Februar', 'März', 'April', 'Mai', 'Juni',
  'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember',
];

/** Month names as rendered on screen. Resolved with t() at the call site. */
const MONTH_KEYS: readonly TranslationKey[] = [
  'doc.month.january', 'doc.month.february', 'doc.month.march',     'doc.month.april',
  'doc.month.may',     'doc.month.june',     'doc.month.july',      'doc.month.august',
  'doc.month.september', 'doc.month.october', 'doc.month.november', 'doc.month.december',
];

/** Display name per check. Identity lives in the `CheckId`, never in this text. */
const CHECK_LABEL_KEYS: Record<CheckId, TranslationKey> = {
  runPresent:              'fin.check.runPresent',
  runStatus:               'fin.check.runStatus',
  tripCount:               'fin.check.tripCount',
  noDuplicateTrips:        'fin.check.noDuplicateTrips',
  driverAssigned:          'fin.check.driverAssigned',
  blockIdPresent:          'fin.check.blockIdPresent',
  timesPresent:            'fin.check.timesPresent',
  shiftCompression:        'fin.check.shiftCompression',
  vehicleSwitchGap:        'fin.check.vehicleSwitchGap',
  driverOverlap:           'fin.check.driverOverlap',
  vehicleOverlap:          'fin.check.vehicleOverlap',
  stundennachweisCoverage: 'fin.check.stundennachweisCoverage',
  stundennachweisPreview:  'fin.check.stundennachweisPreview',
};

/**
 * Remediation hints per failed check, keyed by the stable id. Values are
 * TranslationKeys resolved where they are rendered.
 */
const CHECK_SUGGESTIONS: Partial<Record<CheckId, readonly TranslationKey[]>> = {
  vehicleSwitchGap: [
    'fin.suggest.vehicleSwitchGap.1',
    'fin.suggest.vehicleSwitchGap.2',
    'fin.suggest.vehicleSwitchGap.3',
    'fin.suggest.vehicleSwitchGap.4',
  ],
  driverOverlap: [
    'fin.suggest.driverOverlap.1',
    'fin.suggest.driverOverlap.2',
    'fin.suggest.driverOverlap.3',
  ],
  vehicleOverlap: [
    'fin.suggest.vehicleOverlap.1',
    'fin.suggest.vehicleOverlap.2',
    'fin.suggest.vehicleOverlap.3',
    'fin.suggest.vehicleOverlap.4',
  ],
  driverAssigned: [
    'fin.suggest.driverAssigned.1',
  ],
  blockIdPresent: [
    'fin.suggest.blockIdPresent.1',
    'fin.suggest.blockIdPresent.2',
  ],
  timesPresent: [
    'fin.suggest.timesPresent.1',
    'fin.suggest.timesPresent.2',
  ],
  stundennachweisPreview: [
    'fin.suggest.stundennachweisPreview.1',
    'fin.suggest.stundennachweisPreview.2',
    'fin.suggest.stundennachweisPreview.3',
  ],
  stundennachweisCoverage: [
    'fin.suggest.stundennachweisCoverage.1',
    'fin.suggest.stundennachweisCoverage.2',
    'fin.suggest.stundennachweisCoverage.3',
    'fin.suggest.stundennachweisCoverage.4',
  ],
};

/**
 * Sentinel for "this check passed and the detail adds nothing" — it is compared
 * with `===` when deciding whether to render the detail, so it is a value, not
 * a label. It reads identically in German and English.
 */
const DETAIL_OK = 'OK';

function minsToHHMM(m: number): string {
  if (m <= 0) return '0:00';
  return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`;
}

function fmtDateTime(iso: string): string {
  try {
    return new Date(iso).toLocaleString('de-DE', { dateStyle: 'medium', timeStyle: 'short' });
  } catch {
    return iso;
  }
}

// ── Main component ─────────────────────────────────────────────────────────

export default function FinalizePlanningModal({ run, companyId, userId, onClose, onFinalized }: Props) {
  const { t, tPlural } = useTranslation();

  // `runChecks` reads the translator through a ref rather than taking it as a
  // dependency: it is re-run by an effect keyed on its own identity, so a new
  // `t` after a language switch would re-query the database and reset a
  // finished run back to 'checking', discarding the downloadable snapshot.
  const tRef = useRef(t);
  const tPluralRef = useRef(tPlural);
  useEffect(() => { tRef.current = t; tPluralRef.current = tPlural; }, [t, tPlural]);

  const [step, setStep] = useState<'idle' | 'checking' | 'ready' | 'finalizing' | 'done' | 'blocked'>('idle');
  const [checks, setChecks] = useState<CheckResult[]>([]);
  const [snapshot, setSnapshot] = useState<FinalSnapshot | null>(null);
  const [error, setError] = useState('');
  const [finalizationId, setFinalizationId] = useState('');
  const [finalizedAt, setFinalizedAt] = useState('');
  const [xlsxDownloading, setXlsxDownloading] = useState(false);
  const [xlsxDone, setXlsxDone] = useState(false);
  const [downloadingStundenDriverId, setDownloadingStundenDriverId] = useState<string | null>(null);
  const [expandedSuggestions, setExpandedSuggestions] = useState<Set<number>>(new Set());
  const [showStundenPreview, setShowStundenPreview] = useState(false);

  function toggleSuggestions(index: number): void {
    setExpandedSuggestions(prev => {
      const next = new Set(prev);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  }

  // ── Pre-flight checks + snapshot build ──────────────────────────────────

  const runChecks = useCallback(async () => {
    setStep('checking');
    setError('');
    setChecks([]);
    setSnapshot(null);

    const tr = tRef.current;
    const trPlural = tPluralRef.current;

    try {
      // Resolve the vehicle switch buffer from the applied run settings.
      // Falls back to the default if not stored (older runs).
      const settingsJson = run.settings_json ?? {};
      const storedBuffer = settingsJson['vehicle_switch_buffer_minutes'];
      const MIN_CAR_SWITCH_GAP_MINUTES: number =
        (typeof storedBuffer === 'number' && storedBuffer >= 0)
          ? storedBuffer
          : DEFAULT_CAR_SWITCH_GAP_MINUTES;

      const results: CheckResult[] = [];

      // 1. Confirm planning run is still 'applied'
      const { data: runRow, error: runErr } = await supabase
        .from('company_planning_runs')
        .select('id, status, apply_summary_json')
        .eq('id', run.id)
        .single();

      if (runErr || !runRow) {
        results.push({ id: 'runPresent', ok: false, detail: runErr ? formatError(runErr) : tr('fin.detail.runNotFound') });
        setChecks(results);
        setStep('blocked');
        return;
      }
      results.push({
        id: 'runStatus',
        ok: runRow.status === 'applied',
        // 'applied' is the stored run status, not a label.
        detail: runRow.status === 'applied' ? 'applied' : tr('fin.detail.runStatusMismatch', { status: String(runRow.status) }),
      });

      // The Bundesland decides which days are public holidays on the sheet and in the premium columns.
      const { data: settingsRow, error: settingsErr } = await supabase.from('company_settings').select('state').eq('company_id', companyId).maybeSingle();
      const bundesland = bundeslandFromSettingsRead(settingsRow as { state?: string | null } | null, settingsErr);

      // 2. Load all trips for this run (batched)
      const BATCH = 1000;
      const allTrips: Array<{
        id: string;
        trip_date: string;
        start_time: string | null;
        end_time: string | null;
        assigned_driver_id: string | null;
        assigned_driver_name: string | null;
        assignment_block_id: string | null;
        car_identifier: string | null;
        is_canceled: boolean;
        raw_data_json: Record<string, unknown> | null;
      }> = [];

      let offset = 0;
      while (true) {
        const { data, error: tErr } = await supabase
          .from('fahrtenbuch_trips')
          .select('id, trip_date, start_time, end_time, assigned_driver_id, assigned_driver_name, assignment_block_id, car_identifier, is_canceled, raw_data_json')
          .eq('company_id', companyId)
          .eq('assignment_planning_run_id', run.id)
          .order('id', { ascending: true })
          .range(offset, offset + BATCH - 1);
        if (tErr) throw new Error(`${tr('fin.error.loadTrips')}\n${formatError(tErr)}`);
        allTrips.push(...(data ?? []));
        if ((data?.length ?? 0) < BATCH) break;
        offset += BATCH;
      }

      const nonCanceled = allTrips.filter(trip => !trip.is_canceled);
      const expectedUpdated = (runRow.apply_summary_json as Record<string, unknown> | null)?.updated_trips;
      const expectedCount = typeof expectedUpdated === 'number' ? expectedUpdated : null;

      // 3. Trip count
      results.push({
        id: 'tripCount',
        ok: expectedCount === null || nonCanceled.length === expectedCount,
        detail: expectedCount !== null
          ? tr('fin.detail.tripCountExpected', { actual: nonCanceled.length, expected: expectedCount })
          : tr('fin.detail.tripCount', { count: nonCanceled.length }),
      });

      // 4. No duplicate trip IDs
      const idSet = new Set<string>();
      const dups: string[] = [];
      for (const trip of allTrips) {
        if (idSet.has(trip.id)) dups.push(trip.id);
        idSet.add(trip.id);
      }
      results.push({
        id: 'noDuplicateTrips',
        ok: dups.length === 0,
        detail: dups.length === 0 ? DETAIL_OK : tr('fin.detail.duplicates', { count: dups.length }),
      });

      // 5. No trips without driver
      const missingDriver = nonCanceled.filter(trip => !trip.assigned_driver_id).length;
      results.push({
        id: 'driverAssigned',
        ok: missingDriver === 0,
        detail: missingDriver === 0 ? DETAIL_OK : tr('fin.detail.withoutDriver', { count: missingDriver }),
      });

      // 6. No trips without block ID
      const missingBlock = nonCanceled.filter(trip => !trip.assignment_block_id).length;
      results.push({
        id: 'blockIdPresent',
        ok: missingBlock === 0,
        detail: missingBlock === 0 ? DETAIL_OK : tr('fin.detail.withoutBlockId', { count: missingBlock }),
      });

      // 7. No trips without times
      const missingTime = nonCanceled.filter(trip => !trip.start_time || !trip.end_time).length;
      results.push({
        id: 'timesPresent',
        ok: missingTime === 0,
        detail: missingTime === 0 ? DETAIL_OK : tr('fin.detail.withoutTimes', { count: missingTime }),
      });

      // 8. Schicht compression, and a warning about the Stundennachweis duration
      //    limits. This row reports; it does not gate. Three reasons, measured:
      //
      //    · The count of three is not a limit. CLAUDE.md: "Schicht compression
      //      (max 3 shifts/day) is display- and export-only." Measured on staging
      //      26.09.2026: 1090 of 1178 driver-days (92.5%) compress, so gating on
      //      it would stop almost every month from being finalized. The condition
      //      that used to sit here — `merged.length > 3` after a loop that exits
      //      at `<= 3` — was unreachable, so this check has always voted "pass".
      //      A gate that always passes is worse than no gate, hence the label
      //      change: this row is a note now, and says so.
      //
      //    · The two duration limits ARE enforced, but downstream and not here:
      //      validateRowDurations in StundennachweisPage blocks save and PDF
      //      export for a Schicht over 4:30 or a day over 8:30 (:3562, :3584,
      //      :3718, :3727). It measures the three built Stundennachweis rows;
      //      this screen has the raw merged windows. Those are not the same
      //      number, so failing here on this one would risk refusing a month the
      //      Stundennachweis would have accepted. It warns instead, and names the
      //      day, so the operator is not left to discover it two screens later.
      //
      //    · The arithmetic is now absolute instants, per CLAUDE.md: "Build
      //      intervals from date-midnight-ms + secondOfDay * 1000, never from a
      //      bare HH:MM:SS string." The old toMins() gave end < start for a ride
      //      over midnight, so two overlapping night shifts merged to two rows
      //      where the same overlap in daylight merged to one — which made the
      //      compressed-day count itself wrong. See utils/shiftDayLimits.ts.
      const dayShifts = new Map<string, DayWindow[]>();
      for (const trip of nonCanceled) {
        if (!trip.start_time || !trip.end_time || !trip.assigned_driver_id) continue;
        const startMs = parseTsMs(trip.trip_date, trip.start_time);
        let endMs = parseTsMs(trip.trip_date, trip.end_time);
        if (endMs <= startMs) endMs += 86400000; // the ride ended after midnight
        const key = `${trip.assigned_driver_id}_${trip.trip_date}`;
        const arr = dayShifts.get(key) ?? [];
        arr.push({ startMs, endMs });
        dayShifts.set(key, arr);
      }
      let compressedDayCount = 0;
      const durationWarnings: string[] = [];
      for (const [dayKey, windows] of dayShifts) {
        const day = assessDay(windows);
        if (day.needsCompression) compressedDayCount++;
        if (!day.exceedsDayLimit && !day.exceedsShiftLimit) continue;
        const [dId, date] = dayKey.split('_');
        const dName = nonCanceled.find(trip => trip.assigned_driver_id === dId)?.assigned_driver_name ?? dId;
        durationWarnings.push(tr('fin.detail.durationWarningLine', {
          driver: dName,
          date,
          day: formatShiftDuration(day.dayMinutes),
          shift: formatShiftDuration(day.longestShiftMinutes),
        }));
      }
      const compressionNote = compressedDayCount > 0
        ? trPlural({ one: 'fin.detail.compressedDays.one', other: 'fin.detail.compressedDays.other' }, compressedDayCount)
        : DETAIL_OK;
      results.push({
        id: 'shiftCompression',
        ok: true, // a note, never a gate — see the three reasons above
        detail: durationWarnings.length === 0
          ? compressionNote
          : `${compressionNote}\n${tr('fin.detail.durationWarning', { count: durationWarnings.length })}\n${durationWarnings.slice(0, 10).join('\n')}${durationWarnings.length > 10 ? `\n${tr('fin.detail.andMore', { count: durationWarnings.length - 10 })}` : ''}`,
      });

      // ── Inner helpers: full-timestamp math (avoids HH:MM wrap-around) ────
      function parseTsMs(date: string, time: string): number {
        return new Date(`${date}T${time.slice(0, 5)}:00`).getTime();
      }
      function localDateStr(ms: number): string {
        const d = new Date(ms);
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      }
      function msToHHMM(ms: number): string {
        const d = new Date(ms);
        return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      }

      // 9. Fahrzeugwechsel zu kurz — same driver, different car, 0 ≤ gap < 30 min
      // Uses resolveActualRideWindow for correct midnight/cross-day timestamps.
      type TripForSwitch = {
        trip_date: string;
        start_time: string | null;
        end_time: string | null;
        assigned_driver_id: string;
        assigned_driver_name: string | null;
        car_identifier: string;
        raw_data_json: Record<string, unknown> | null;
      };
      const switchViolations: string[] = [];
      const byDriver = new Map<string, TripForSwitch[]>();
      for (const trip of nonCanceled) {
        if (!trip.assigned_driver_id || !trip.car_identifier || !trip.start_time || !trip.end_time) continue;
        const key = trip.assigned_driver_id;
        if (!byDriver.has(key)) byDriver.set(key, []);
        byDriver.get(key)!.push(trip as TripForSwitch);
      }
      for (const trips of byDriver.values()) {
        trips.sort((a, b) => {
          const aRw = resolveActualRideWindow(a);
          const bRw = resolveActualRideWindow(b);
          return aRw.actualStartMs - bRw.actualStartMs;
        });
        for (let i = 1; i < trips.length; i++) {
          const prev = trips[i - 1];
          const curr = trips[i];
          if (prev.car_identifier === curr.car_identifier) continue;
          const prevRw = resolveActualRideWindow(prev);
          const currRw = resolveActualRideWindow(curr);
          const gapMs = currRw.actualStartMs - prevRw.actualEndMs;
          const gapMinutes = gapMs / 60000;
          if (gapMinutes < 0 || gapMinutes >= MIN_CAR_SWITCH_GAP_MINUTES) continue;
          const driverName = prev.assigned_driver_name ?? prev.assigned_driver_id;
          switchViolations.push(tr('fin.detail.vehicleSwitchLine', {
            driver: driverName,
            date: fmtAbsDate(prevRw.actualEndMs),
            fromCar: prev.car_identifier,
            toCar: curr.car_identifier,
            end: fmtAbsTime(prevRw.actualEndMs),
            start: fmtAbsTime(currRw.actualStartMs),
            // German decimal comma is kept in both languages.
            gap: gapMinutes.toFixed(1).replace('.', ','),
          }));
        }
      }
      results.push({
        id: 'vehicleSwitchGap',
        ok: switchViolations.length === 0,
        detail: switchViolations.length === 0 ? DETAIL_OK : switchViolations.join('\n'),
      });

      // 10. Fahrer-Überschneidungen — same assigned driver, overlapping trips (negative gap)
      const driverOverlapViolations: string[] = [];
      for (const driverTrips of byDriver.values()) {
        for (let i = 1; i < driverTrips.length; i++) {
          const prev = driverTrips[i - 1];
          const curr = driverTrips[i];
          const prevRw = resolveActualRideWindow(prev);
          const currRw = resolveActualRideWindow(curr);
          const gapMs = currRw.actualStartMs - prevRw.actualEndMs;
          if (gapMs < 0) {
            const overlapMin = Math.round(-gapMs / 60000);
            if (overlapMin <= 0) continue;
            const driverName = prev.assigned_driver_name ?? prev.assigned_driver_id;
            const prevCar = prev.car_identifier ?? '?';
            const currCar = curr.car_identifier ?? '?';
            driverOverlapViolations.push(tr('fin.detail.driverOverlapLine', {
              driver: driverName,
              firstCar: prevCar,
              firstWindow: `${fmtAbsDateTime(prevRw.actualStartMs)}–${fmtAbsTime(prevRw.actualEndMs)}`,
              secondCar: currCar,
              secondWindow: `${fmtAbsDateTime(currRw.actualStartMs)}–${fmtAbsTime(currRw.actualEndMs)}`,
              minutes: overlapMin,
            }));
          }
        }
      }
      results.push({
        id: 'driverOverlap',
        ok: driverOverlapViolations.length === 0,
        detail: driverOverlapViolations.length === 0 ? DETAIL_OK : driverOverlapViolations.join('\n'),
      });

      // 11. Fahrzeug-Überschneidungen — same car, different drivers, overlapping times
      const overlapViolations: string[] = [];
      const byCar = new Map<string, Array<{
        trip_date: string; start_time: string | null; end_time: string | null;
        assigned_driver_id: string; assigned_driver_name: string | null;
        raw_data_json: Record<string, unknown> | null;
      }>>();
      for (const trip of nonCanceled) {
        if (!trip.car_identifier || !trip.start_time || !trip.end_time || !trip.assigned_driver_id) continue;
        const arr = byCar.get(trip.car_identifier) ?? [];
        arr.push({ trip_date: trip.trip_date, start_time: trip.start_time, end_time: trip.end_time, assigned_driver_id: trip.assigned_driver_id, assigned_driver_name: trip.assigned_driver_name, raw_data_json: trip.raw_data_json });
        byCar.set(trip.car_identifier, arr);
      }
      for (const [carId, carTrips] of byCar) {
        carTrips.sort((a, b) => {
          const aRw = resolveActualRideWindow(a);
          const bRw = resolveActualRideWindow(b);
          return aRw.actualStartMs - bRw.actualStartMs;
        });
        for (let i = 1; i < carTrips.length; i++) {
          const prev = carTrips[i - 1];
          const curr = carTrips[i];
          if (prev.assigned_driver_id === curr.assigned_driver_id) continue;
          const prevRw = resolveActualRideWindow(prev);
          const currRw = resolveActualRideWindow(curr);
          if (currRw.actualStartMs < prevRw.actualEndMs) {
            const pd = prev.assigned_driver_name ?? prev.assigned_driver_id;
            const cd = curr.assigned_driver_name ?? curr.assigned_driver_id;
            const overlapMin = Math.round((prevRw.actualEndMs - currRw.actualStartMs) / 60000);
            overlapViolations.push(tr('fin.detail.vehicleOverlapLine', {
              vehicle: carId,
              date: fmtAbsDate(prevRw.actualStartMs),
              firstDriver: pd,
              firstWindow: `${fmtAbsTime(prevRw.actualStartMs)}–${fmtAbsTime(prevRw.actualEndMs)}`,
              secondDriver: cd,
              secondWindow: `${fmtAbsTime(currRw.actualStartMs)}–${fmtAbsTime(currRw.actualEndMs)}`,
              minutes: overlapMin,
            }));
          }
        }
      }
      results.push({
        id: 'vehicleOverlap',
        ok: overlapViolations.length === 0,
        detail: overlapViolations.length === 0 ? DETAIL_OK : overlapViolations.join('\n'),
      });

      // 11. Build blocks from trips (time-interval based — no assignment_block_id dependency).
      // Group every non-canceled trip by (driver_id, trip_date), sort by start,
      // merge overlapping/touching intervals so every trip is covered.
      type FinBlock = FinPiece;

      // Collect absolute intervals per (driverId, serviceDate)
      interface FinInterval {
        sMs: number; eMs: number;
        driverId: string; driverName: string; serviceDate: string;
      }
      const finIntervals: FinInterval[] = [];
      for (const trip of nonCanceled) {
        if (!trip.start_time || !trip.end_time || !trip.assigned_driver_id) continue;
        const rw = resolveActualRideWindow({
          trip_date: trip.trip_date,
          start_time: trip.start_time,
          end_time: trip.end_time,
          raw_data_json: trip.raw_data_json,
        });
        const sMs = rw.actualStartMs > 0 ? rw.actualStartMs : parseTsMs(trip.trip_date, trip.start_time);
        let eMs = rw.actualEndMs > 0 ? rw.actualEndMs : parseTsMs(trip.trip_date, trip.end_time);
        if (eMs <= sMs) eMs += 86400000;
        finIntervals.push({
          sMs, eMs,
          driverId: trip.assigned_driver_id,
          driverName: trip.assigned_driver_name ?? trip.assigned_driver_id,
          serviceDate: trip.trip_date,
        });
      }

      // Group by (driverId, serviceDate), sort, merge
      const finGroupMap = new Map<string, FinInterval[]>();
      for (const iv of finIntervals) {
        const key = `${iv.driverId}|${iv.serviceDate}`;
        const arr = finGroupMap.get(key) ?? [];
        arr.push(iv);
        finGroupMap.set(key, arr);
      }

      const finBlocks: FinBlock[] = [];
      let finBlockSeq = 0;
      for (const [, ivs] of finGroupMap) {
        ivs.sort((a, b) => a.sMs - b.sMs);
        // Merge overlapping/touching
        interface Span { sMs: number; eMs: number; driverId: string; driverName: string; serviceDate: string; }
        const spans: Span[] = [];
        for (const iv of ivs) {
          const last = spans[spans.length - 1];
          if (!last || iv.sMs > last.eMs) {
            spans.push({ sMs: iv.sMs, eMs: iv.eMs, driverId: iv.driverId, driverName: iv.driverName, serviceDate: iv.serviceDate });
          } else {
            last.eMs = Math.max(last.eMs, iv.eMs);
          }
        }
        for (const span of spans) {
          if (span.eMs <= span.sMs) continue;
          finBlocks.push({
            block_id: `fin_${finBlockSeq++}`,
            driver_id: span.driverId, driver_name: span.driverName,
            service_date: span.serviceDate,
            block_start_ms: span.sMs, block_end_ms: span.eMs,
            duration_minutes: Math.floor((span.eMs - span.sMs) / 60000),
            premium: emptyPremium(),
          });
        }
      }

      // ── Coverage validation: every non-canceled trip must be covered by its driver's blocks ──
      // Two minutes tolerance for display rounding (PDFs show HH:MM, trips have seconds).
      const COVERAGE_TOLERANCE_MS = 2 * 60 * 1000;
      const blocksByDriverForCoverage = new Map<string, { sMs: number; eMs: number }[]>();
      for (const b of finBlocks) {
        const arr = blocksByDriverForCoverage.get(b.driver_id) ?? [];
        arr.push({ sMs: b.block_start_ms, eMs: b.block_end_ms });
        blocksByDriverForCoverage.set(b.driver_id, arr);
      }
      interface UncoveredEntry { tripId: string; driverName: string; date: string; vehicle: string; start: string; end: string; }
      const uncoveredTrips: UncoveredEntry[] = [];
      for (const trip of nonCanceled) {
        if (!trip.start_time || !trip.end_time || !trip.assigned_driver_id) continue;
        const rw = resolveActualRideWindow({
          trip_date: trip.trip_date, start_time: trip.start_time, end_time: trip.end_time, raw_data_json: trip.raw_data_json,
        });
        const tSMs = rw.actualStartMs > 0 ? rw.actualStartMs : parseTsMs(trip.trip_date, trip.start_time);
        let tEMs = rw.actualEndMs > 0 ? rw.actualEndMs : parseTsMs(trip.trip_date, trip.end_time);
        if (tEMs <= tSMs) tEMs += 86400000;
        const driverBlocks = blocksByDriverForCoverage.get(trip.assigned_driver_id) ?? [];
        const isCovered = driverBlocks.some(b =>
          b.sMs <= tSMs + COVERAGE_TOLERANCE_MS &&
          b.eMs >= tEMs - COVERAGE_TOLERANCE_MS,
        );
        if (!isCovered) {
          uncoveredTrips.push({
            tripId: trip.id,
            driverName: trip.assigned_driver_name ?? trip.assigned_driver_id,
            date: trip.trip_date,
            vehicle: trip.car_identifier ?? '—',
            start: msToHHMM(tSMs),
            end: msToHHMM(tEMs),
          });
        }
      }
      if (uncoveredTrips.length > 0) {
        console.error('[FinalizePlanningModal] Uncovered trips:', uncoveredTrips);
      }
      const coverageLines: string[] = [];
      if (uncoveredTrips.length > 0) {
        coverageLines.push(trPlural(
          { one: 'fin.detail.uncoveredHeading.one', other: 'fin.detail.uncoveredHeading.other' },
          uncoveredTrips.length,
        ));
        for (const u of uncoveredTrips.slice(0, 20)) {
          coverageLines.push(`${u.driverName} · ${u.date} · ${u.vehicle} · ${u.start}–${u.end}`);
        }
        if (uncoveredTrips.length > 20) {
          coverageLines.push(tr('fin.detail.andMoreTrips', { count: uncoveredTrips.length - 20 }));
        }
      }
      results.push({
        id: 'stundennachweisCoverage',
        ok: uncoveredTrips.length === 0,
        detail: uncoveredTrips.length === 0
          ? tr('fin.detail.coverageOk', { count: nonCanceled.length })
          : coverageLines.join('\n'),
      });

      /*
       * Cut every block at LOCAL midnight, so a day's figures are that day's.
       *
       * `service_date` was `trip.trip_date` — the date the imported file gives the
       * ride — and a block inherits it from the first ride in it. So a block from
       * 23:30 Saturday to 01:15 Sunday was filed wholly under **Saturday**: its 75
       * Sunday minutes earned no Sonntag premium, while the mirror case, 23:30
       * Sunday to 01:15 Monday, gave the Sonntag premium to Monday's minutes.
       * The Uber export makes this worse than it sounds, because it dates a ride
       * starting just after midnight to the *previous* day (CLAUDE.md says so of
       * `trip_date`), so the two errors do not cancel out.
       *
       * **Measured LIVE: 33 trips / 401 minutes across 19 driver-month documents
       * in the four finalized months (May-Aug 2026).**
       *
       * Three properties this keeps, and each is a reason the split is here and
       * not somewhere easier:
       *
       *   - **It is minute-preserving.** The pieces tile the block, so every
       *     driver's Grundlohn total, work minutes and night minutes are
       *     byte-identical to before; only the day each minute is attributed to
       *     moves. `computeBlockNight` already walks local days, so summing it per
       *     piece equals calling it once on the whole block.
       *   - **It runs after the coverage check**, which asserts that one block
       *     contains each whole trip (`b.sMs <= tSMs && b.eMs >= tEMs`). Splitting
       *     first would make every cross-midnight trip read as uncovered and fail
       *     a blocking pre-flight check — the finalization gate has no override.
       *   - **It runs before the compression loop**, so the max-three rule is
       *     applied to the day's real pieces. A driver-day may therefore gain a
       *     piece and start compressing where it did not before; that is correct,
       *     and compression stays display-only either way.
       */
      const finDayBlocks: FinBlock[] = finBlocks.flatMap(b =>
        splitAtLocalMidnight(b.block_start_ms, b.block_end_ms).map((piece, i) => {
          // Classified once, with the start of the block the piece was cut from (§ 3b Abs. 3).
          const premium = classifyPiece(piece.startMs, piece.endMs, b.block_start_ms, bundesland);
          return {
            block_id: i === 0 ? b.block_id : `${b.block_id}_d${i}`,
            driver_id: b.driver_id,
            driver_name: b.driver_name,
            // The piece's own local calendar day, never the file's date.
            service_date: piece.dateKey,
            block_start_ms: piece.startMs,
            block_end_ms: piece.endMs,
            // Apportioned, not floored per piece — see `splitAtLocalMidnight`.
            // The night buckets need no such care: `computeBlockNight` already
            // floors per local day inside its own loop, so calling it per piece
            // floors exactly the same overlaps as calling it on the whole block.
            duration_minutes: piece.minutes,
            premium,
          };
        }),
      );

      const driverMap = new Map<string, DriverSummary & { blockSet: Set<string> }>();
      for (const trip of nonCanceled) {
        const name = trip.assigned_driver_name ?? tr('fin.unknownDriver');
        const key = trip.assigned_driver_id ?? name;
        if (!driverMap.has(key)) {
          driverMap.set(key, { id: key, name, trips: 0, blocks: 0, blockSet: new Set(), workMinutes: 0, nightMinutes: 0, sundayMinutes: 0, expectedBrutto: null });
        }
        const d = driverMap.get(key)!;
        d.trips++;
        if (trip.assignment_block_id) d.blockSet.add(trip.assignment_block_id);
      }
      // Accumulate the summary from the day-split pieces: `workMinutes` is the pieces' minutes;
      // `nightMinutes` and `sundayMinutes` are the classifier's buckets (night25 + night40, the table's
      // 20:00 window, and Sunday without holiday time), so the modal and both PDFs agree.
      for (const b of finDayBlocks) {
        const d = driverMap.get(b.driver_id);
        if (!d) continue;
        d.workMinutes  += b.duration_minutes;
        d.nightMinutes += Math.round((b.premium.night25Sec + b.premium.night40Sec) / 60);
        d.sundayMinutes += Math.round(b.premium.sundaySec / 60);
      }

      // Build per-driver per-day PDF rows (used for Stundennachweis download in done state)
      const driverDateBlocks = new Map<string, Map<string, FinBlock[]>>();
      for (const b of finDayBlocks) {
        if (!driverDateBlocks.has(b.driver_id)) driverDateBlocks.set(b.driver_id, new Map());
        const dateMap = driverDateBlocks.get(b.driver_id)!;
        const arr = dateMap.get(b.service_date) ?? [];
        arr.push(b);
        dateMap.set(b.service_date, arr);
      }
      const driverPdfMap = new Map<string, { rows: PdfDayRow[]; totals: PdfTotals }>();
      for (const [driverId, dateMap] of driverDateBlocks) {
        driverPdfMap.set(driverId, buildDriverDayRows(dateMap, bundesland));
      }

      const drivers: DriverSummary[] = [...driverMap.values()].map(d => ({
        id: d.id,
        name: d.name,
        trips: d.trips,
        blocks: d.blockSet.size,
        workMinutes: d.workMinutes,
        nightMinutes: d.nightMinutes,
        sundayMinutes: d.sundayMinutes,
        expectedBrutto: d.expectedBrutto,
        pdfData: driverPdfMap.get(d.id),
      })).sort((a, b) => b.trips - a.trips);

      // Check: Stundennachweis Preview generierbar for all assigned drivers
      const snMissing = drivers.filter(d => !d.pdfData || d.pdfData.rows.length === 0).map(d => d.name);
      results.push({
        id: 'stundennachweisPreview',
        ok: snMissing.length === 0,
        detail: snMissing.length === 0
          ? tr('fin.detail.previewOk', { count: drivers.length })
          : tr('fin.detail.driversWithoutData', { drivers: snMissing.join(', ') }),
      });

      const snap: FinalSnapshot = {
        totalTrips: nonCanceled.length,
        driverCount: drivers.length,
        drivers,
        // Store aggregate data in DB; exclude pdfData (large, in-session only)
        driverSummaryJson: {
          drivers: drivers.map(d => ({
            id: d.id, name: d.name, trips: d.trips, blocks: d.blocks,
            workMinutes: d.workMinutes, nightMinutes: d.nightMinutes,
            sundayMinutes: d.sundayMinutes, expectedBrutto: d.expectedBrutto,
          })),
        },
      };

      setChecks(results);
      setSnapshot(snap);

      const allOk = results.every(r => r.ok);
      setStep(allOk ? 'ready' : 'blocked');
    } catch (e) {
      console.error('Finalization consistency check failed', e);
      setError(formatError(e));
      setStep('blocked');
    }
  }, [run, companyId]);

  useEffect(() => { void runChecks(); }, [runChecks]);

  // ── Finalization ───────────────────────────────────────────────────────

  const handleFinalize = useCallback(async () => {
    if (!snapshot) return;
    setStep('finalizing');
    setError('');
    try {
      // 1. Insert finalization record
      const { data: finRow, error: finErr } = await supabase
        .from('planning_finalizations')
        .insert({
          planning_run_id: run.id,
          company_id: companyId,
          finalized_by: userId ?? null,
          trip_count: snapshot.totalTrips,
          driver_count: snapshot.driverCount,
          driver_summary_json: snapshot.driverSummaryJson,
          is_stale: false,
          document_status: 'ready',
        })
        .select('id, finalized_at')
        .single();

      if (finErr || !finRow) {
        throw new Error(finErr
          ? `${t('fin.error.database')}\n${formatError(finErr)}`
          : t('fin.error.notSaved'));
      }

      setFinalizationId(finRow.id as string);
      setFinalizedAt(finRow.finalized_at as string);

      setStep('done');
      onFinalized(finRow.id as string);
    } catch (e) {
      console.error('Finalization failed', e);
      setError(formatError(e));
      setStep('ready');
    }
  }, [snapshot, run, companyId, userId, onFinalized, t]);

  // ── Re-download Fahrtenbuch ──────────────────────────────────────────

  const handleRedownload = async () => {
    setXlsxDownloading(true);
    try {
      await exportAppliedRunXlsx(run, 'original');
      setXlsxDone(true);
    } finally {
      setXlsxDownloading(false);
    }
  };

  // ── Download per-driver Stundennachweis PDF from finalized snapshot ──

  async function handleDownloadStunden(driver: DriverSummary): Promise<void> {
    if (!driver.pdfData) return;
    setDownloadingStundenDriverId(driver.id);
    try {
      // The run's rides decide: a Stundennachweis built from simulated rides says so.
      const simulated = await importsAreSimulated([run.import_id]);
      const safeName = driver.name.replace(/[/\\:*?"<>|]/g, '_');
      // Banner and filename belong to the statutory Stundennachweis PDF and stay
      // German in both UI languages.
      exportStundennachweisAsPdf(
        {
          driver: { name: driver.name },
          month: run.month,
          year: run.year,
          rows: driver.pdfData.rows,
          totals: driver.pdfData.totals,
          warnings: [`Finalisierter Stundennachweis · ${MONTHS_DE[run.month - 1]} ${run.year}`],
          simulated,
        },
        `Stundennachweis_${safeName}_${MONTHS_DE[run.month - 1]}_${run.year}.pdf`,
      );
    } catch (e) {
      setError(formatError(e));
    } finally {
      setDownloadingStundenDriverId(null);
    }
  }

  // ── Render ─────────────────────────────────────────────────────────────

  const allChecksOk = checks.length > 0 && checks.every(c => c.ok);
  const criticalFails = checks.filter(c => !c.ok);
  const coverageFailed = criticalFails.some(f => f.id === 'stundennachweisCoverage');

  // ── Presentation (phase 5)

  return (
    <div
      className="glass-scrim fixed inset-0 z-[70] flex items-center justify-center p-4 font-ui"
      onClick={step === 'finalizing' || step === 'done' ? undefined : onClose}
    >
      <div
        className="glass-strong flex max-h-[90vh] w-full max-w-2xl flex-col rounded-pane"
        onClick={e => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex shrink-0 items-start justify-between border-b border-line px-5 py-4">
          <div>
            <h3 className="flex items-center gap-2 text-base font-bold text-fg">
              <Sparkles size={16} className="text-caution" />
              {t('fin.title')}
            </h3>
            <p className="mt-1 text-xs text-fg-subtle">
              {t(MONTH_KEYS[run.month - 1])} {run.year} · {run.file_name || run.id.slice(0, 8)}
            </p>
          </div>
          <button
            onClick={onClose}
            disabled={step === 'finalizing'}
            className="inline-flex size-8 items-center justify-center rounded-tight text-fg-subtle hover:bg-sunken hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-40 [@media(pointer:coarse)]:size-10"
            aria-label={t('common.close')}
          >
            <X size={16} />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">

          {/* Checks */}
          <div>
            <div className="mb-3 flex items-center gap-2">
              <span className="text-xs font-bold uppercase tracking-wider text-fg-subtle">
                {t('fin.checksHeading')}
              </span>
              {step === 'checking' && <Loader2 size={12} className="text-fg-subtle motion-safe:animate-spin" />}
            </div>
            <div className="space-y-1.5">
              {step === 'checking' && checks.length === 0 && (
                <div className="py-2 text-sm text-fg-subtle">{t('fin.checksRunning')}</div>
              )}
              {checks.map((c, i) => {
                const suggestions = CHECK_SUGGESTIONS[c.id];
                return (
                <div key={c.id} className="flex items-start gap-2.5 text-sm">
                  {c.ok
                    ? <CheckCircle2 size={15} className="mt-0.5 shrink-0 text-positive" />
                    : <AlertTriangle size={15} className="mt-0.5 shrink-0 text-critical" />
                  }
                  <div className="min-w-0 flex-1">
                    <span className="sr-only">{c.ok ? t('common.ok') : t('common.error')}: </span>
                    <span className="font-medium text-fg">{t(CHECK_LABEL_KEYS[c.id])}</span>
                    {!c.ok && (
                      <div className="mt-0.5 space-y-0.5">
                        {c.detail.split('\n').map((line, li) => (
                          <div key={li} className="text-xs text-critical">{line}</div>
                        ))}
                      </div>
                    )}
                    {c.ok && c.detail !== DETAIL_OK && (
                      <span className="ms-2 text-xs text-fg-subtle">{c.detail}</span>
                    )}
                    {/* Suggestions for failed checks */}
                    {!c.ok && suggestions && (
                      <div className="mt-1.5">
                        <button
                          className="inline-flex items-center gap-1 rounded-chip text-xs font-semibold text-brand-text transition-colors hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
                          onClick={() => toggleSuggestions(i)}
                        >
                          {expandedSuggestions.has(i)
                            ? <><ChevronUp size={11} /> {t('fin.hideSuggestions')}</>
                            : <><ChevronDown size={11} /> {t('fin.showSuggestions')}</>
                          }
                        </button>
                        {expandedSuggestions.has(i) && (
                          <ul className="mt-1.5 space-y-1 border-s-2 border-brand/30 ps-3">
                            {suggestions.map((suggestionKey, si) => (
                              <li key={suggestionKey} className="text-xs text-fg-muted">
                                <span className="font-semibold text-brand-text">
                                  {t('fin.suggestionNumber', { index: si + 1 })}
                                </span>{' '}{t(suggestionKey)}
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    )}
                  </div>
                </div>
                );
              })}
            </div>
          </div>

          {/* Blocked banner */}
          {step === 'blocked' && criticalFails.length > 0 && (
            <Alert
              tone="critical"
              icon={Lock}
              title={coverageFailed ? t('fin.blockedCoverageTitle') : t('fin.blockedTitle')}
            >
              <p className="text-xs">
                {tPlural({ one: 'fin.blockedCount.one', other: 'fin.blockedCount.other' }, criticalFails.length)}
              </p>
              {coverageFailed && (
                <p className="mt-1 text-xs font-semibold">
                  {t('fin.blockedCoverageBody')}
                </p>
              )}
              <p className="mt-1.5 text-xs">
                {coverageFailed ? t('fin.blockedCoverageHint') : t('fin.blockedGenericHint')}
              </p>
            </Alert>
          )}

          {/* Snapshot summary */}
          {snapshot && (step === 'ready' || step === 'finalizing' || step === 'done') && (
            <div className="glass-card space-y-2 rounded-tile px-4 py-3">
              <div className="mb-1 text-xs font-bold uppercase tracking-wider text-fg-subtle">
                {t('fin.snapshotHeading')}
              </div>
              <div className="grid grid-cols-1 gap-2 text-sm sm:grid-cols-2">
                <div>
                  <span className="text-fg-subtle">{t('fin.totalTrips')}: </span>
                  <strong className="tabular-nums text-fg">{snapshot.totalTrips}</strong>
                </div>
                <div>
                  <span className="text-fg-subtle">{t('common.driver')}: </span>
                  <strong className="tabular-nums text-fg">{snapshot.driverCount}</strong>
                </div>
              </div>
              <div className="mt-1 space-y-1">
                {snapshot.drivers.map(d => (
                  <div key={d.name} className="flex items-center justify-between gap-2 border-b border-line py-1 text-xs last:border-0">
                    <div className="flex min-w-0 items-center gap-2">
                      <Users size={11} className="shrink-0 text-fg-subtle" />
                      <span className="truncate font-medium text-fg">{d.name}</span>
                    </div>
                    <div className="flex flex-wrap justify-end gap-x-3 text-fg-muted tabular-nums">
                      <span>{tPlural({ one: 'fin.tripsCount.one', other: 'fin.tripsCount.other' }, d.trips)}</span>
                      <span>{tPlural({ one: 'fin.blocksCount.one', other: 'fin.blocksCount.other' }, d.blocks)}</span>
                      <span className="whitespace-nowrap">{minsToHHMM(d.workMinutes)} h</span>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Done state */}
          {step === 'done' && (
            <div className="space-y-3 rounded-tile border border-positive/20 bg-positive-soft px-4 py-4">
              <div className="flex items-center gap-2 font-bold text-positive">
                <CheckCircle2 size={16} />
                {t('fin.doneTitle')}
              </div>
              <div className="grid grid-cols-1 gap-x-4 gap-y-1 text-xs text-fg-muted sm:grid-cols-2">
                <div>{t('fin.labelFahrtenbuch')}: <strong className="text-fg">{t('fin.ready')}</strong></div>
                <div>{t('fin.labelStundennachweise')}: <strong className="text-fg">{t('fin.driverCount', { count: snapshot?.driverCount ?? 0 })}</strong></div>
                <div>{t('fin.labelTrips')}: <strong className="tabular-nums text-fg">{snapshot?.totalTrips ?? 0}</strong></div>
                <div>{t('fin.finalizedAt')}: <strong className="tabular-nums text-fg">{fmtDateTime(finalizedAt)}</strong></div>
              </div>
              {/* Fahrtenbuch download */}
              <div className="flex flex-wrap gap-2 pt-1">
                <Button
                  onClick={handleRedownload}
                  disabled={xlsxDownloading}
                  variant="secondary"
                >
                  {xlsxDownloading ? <Loader2 size={14} className="motion-safe:animate-spin" /> : <FileSpreadsheet size={14} />}
                  {t('fin.downloadFahrtenbuch')}
                </Button>
                <Button
                  onClick={() => setShowStundenPreview(true)}
                  variant="secondary"
                >
                  <FileText size={14} />
                  {t('fin.showStundennachweisPreview')}
                </Button>
              </div>
              {/* Per-driver Stundennachweis downloads (from the same finalized snapshot) */}
              {snapshot && snapshot.drivers.some(d => d.pdfData) && (
                <div className="space-y-1.5 pt-1">
                  <div className="text-xs font-semibold uppercase tracking-wider text-fg-subtle">
                    {t('fin.downloadStundennachweise')}
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {snapshot.drivers.map(d => d.pdfData ? (
                      <Button
                        key={d.id}
                        onClick={() => handleDownloadStunden(d)}
                        disabled={downloadingStundenDriverId === d.id}
                        variant="secondary"
                        size="sm"
                      >
                        {downloadingStundenDriverId === d.id
                          ? <Loader2 size={11} className="motion-safe:animate-spin" />
                          : <FileText size={11} />
                        }
                        {d.name}
                      </Button>
                    ) : null)}
                  </div>
                  <p className="text-xs text-fg-subtle">
                    {t('fin.snapshotNote')}
                  </p>
                </div>
              )}
            </div>
          )}

          {/* Note about what finalization does */}
          {(step === 'ready') && (
            <Alert tone="brand" role="note" className="text-xs">
              {t('fin.readyNote')}
            </Alert>
          )}

          {error && (
            <Alert tone="critical">
              <div className={error.includes('\n') ? 'whitespace-pre-wrap font-mono text-xs' : 'whitespace-pre-wrap text-xs'}>
                {error}
              </div>
            </Alert>
          )}
        </div>

        {/* Footer */}
        <div className="flex shrink-0 items-center justify-between gap-2 border-t border-line px-5 py-3">
          <Button
            onClick={onClose}
            disabled={step === 'finalizing'}
            variant="secondary"
          >
            {step === 'done' ? t('common.close') : t('common.cancel')}
          </Button>

          {step !== 'done' && (
            <div className="flex items-center gap-2">
              {step === 'blocked' && (
                <Button
                  onClick={runChecks}
                  variant="secondary"
                >
                  {t('fin.recheck')}
                </Button>
              )}
              <Button
                onClick={handleFinalize}
                disabled={step !== 'ready' || !allChecksOk}
              >
                {step === 'finalizing'
                  ? <><Loader2 size={14} className="motion-safe:animate-spin" /> {t('fin.creating')}</>
                  : <><Sparkles size={14} /> {t('fin.title')}</>
                }
              </Button>
            </div>
          )}
        </div>
      </div>

      {showStundenPreview && (
        <MonatsplanungStundennachweisPreview
          run={{
            id: run.id,
            company_id: run.company_id,
            month: run.month,
            year: run.year,
            status: run.status,
            file_name: run.file_name,
            applied_at: run.applied_at,
            import_id: run.import_id ?? null,
            source_sheet_name: run.source_sheet_name ?? null,
            source_columns_json: run.source_columns_json ?? null,
          }}
          onClose={() => setShowStundenPreview(false)}
        />
      )}
    </div>
  );
}
