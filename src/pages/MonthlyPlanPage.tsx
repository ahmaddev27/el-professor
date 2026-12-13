import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CalendarDays,
  CheckCircle2,
  FileText,
  Info,
  RotateCw,
  Users,
} from 'lucide-react';
import {
  Alert,
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  DataTable,
  EmptyState,
  Field,
  Input,
  NativeSelect,
  PageHeader,
  cn,
  formatEuroCents,
  formatNumber,
  type DataTableColumn,
} from '../components/ui';
import { supabase } from '../lib/supabase';
import { loadProtectedTripIndex } from '../lib/protectedTripLinks';
import { useSuperAdmin } from '../contexts/SuperAdminContext';
import { useCompanyScope } from '../hooks/useCompanyScope';
import { useTranslation } from '../contexts/LanguageContext';
import { transitionArrow, type TranslationKey } from '../i18n';
import MonatsplanungDriverPool, { type PlanningDriver } from '../components/MonatsplanungDriverPool';
import MonthlyPlanDocumentsStep from '../components/MonthlyPlanDocumentsStep';
import { DEFAULT_VEHICLE_SWITCH_BUFFER_MINUTES } from '../utils/monatsplanungPhase3';
import {
  DEFAULT_MAX_BLOCK_MINUTES,
  DEFAULT_MIN_BLOCK_MINUTES,
} from '../utils/monthlyPlan/blocks';
import {
  assignBlocks,
  searchAssignments,
  type PlanQualityField,
  buildAvailability,
  buildBlocks,
  validatePlan,
  type AssignResult,
  type AvailabilityResult,
  type PlanBlock,
  type PlanDriverInput,
  type PlanNote,
  type PlanTripInput,
  type PlanViolation,
  type PlanWarning,
  type RejectedTrip,
  type ValidationResult,
  type VehicleOverlap,
} from '../utils/monthlyPlan';
import {
  describePlanViolation,
  describePlanWarning,
  WARNING_KEYS,
  type PlanMessageContext,
} from '../utils/monthlyPlanMessages';
import {
  buildPlanSummaryRows,
  groupWarnings,
  notesQueryFromDate,
  plannableMonths,
  type PlanImportRow,
  type PlanRowStatus,
  type PlanSummaryRow,
} from '../utils/monthlyPlanScreens';
import { useCompanySettings } from '../contexts/CompanySettingsContext';
import { storedPlanFromGenerated } from '../utils/monthlyPlanDocuments';
import { ownerFreeTime } from '../utils/monthlyPlan/ownerFreeTime';
import { getBusinessMonthRange } from '../utils/weekCalculations';
import { calcSalaryFromIncome, sumIncomeAmount } from '../utils/salaryDue';
import {
  savePlanAndConfirm,
  type ConfirmResult,
  type MonthlyPlanConfirmReason,
} from '../utils/monthlyPlanPersistence';

/**
 * One sentence per refusal, because each one tells the operator something
 * different about what to do next: a role that may not edit Dokumente, a company
 * whose state forbids it, a plan whose data moved under it, a rule it breaks.
 * Collapsing them into "saving failed" would throw away the only part that is
 * actionable. `plan_exists` is absent on purpose — it is a choice, not an error,
 * and it is rendered as one.
 */
const SAVE_REASON_KEYS: Partial<Record<MonthlyPlanConfirmReason, TranslationKey>> = {
  unauthenticated:        'mplan.save.reason.unauthenticated',
  no_company:             'mplan.save.reason.noCompany',
  not_authorized:         'mplan.save.reason.notAuthorized',
  invalid_payload:        'mplan.save.reason.invalidPayload',
  monthly_plan_rows_lost: 'mplan.save.reason.rowsLost',
  network:                'mplan.save.reason.network',
  plan_not_found:         'mplan.save.reason.planNotFound',
  not_a_draft:            'mplan.save.reason.notADraft',
  plan_empty:             'mplan.save.reason.planEmpty',
  driver_not_in_plan:     'mplan.save.reason.driverNotInPlan',
  driver_overlap:         'mplan.save.reason.driverOverlap',
  vehicle_switch_gap:     'mplan.save.reason.switchGap',
  no_usable_range:        'mplan.save.reason.noUsableRange',
  exceeds_hours_cap:      'mplan.save.reason.exceedsCap',
};

/**
 * The monthly plan, as the four screens §1 asks for (acceptance criteria 1–4,
 * 13, 14).
 *
 * ## The rule this file preserves, and it is the only one it has
 *
 * **It decides nothing about planning.** Every block boundary, every constraint,
 * every hours figure, every status and every finding comes from
 * `src/utils/monthlyPlan/` — the five engine modules of §15 — and everything the
 * screen derives from them is in `src/utils/monthlyPlanScreens.ts`, which is
 * tested without a renderer. A screen that recomputes a figure is how a screen
 * and a document come to disagree about the same month, which is the whole
 * reason the engine is a separate, pure layer.
 *
 * Two consequences worth stating, because they are easy to undo:
 *
 *   - **The plan works from salaries, not hours** (owner's decision,
 *     01.10.2026). Neither `drivers.target_monthly_hours` nor
 *     `drivers.max_monthly_hours` is read: a driver's range is
 *     `min_salary / hourly_rate` to `max_salary / hourly_rate` and nothing
 *     narrows it. `PlanDriverInput` has no field for either, so this file cannot
 *     pass one even by accident, and there is deliberately no `Monatsziel`
 *     column and no explicit-cap marker.
 *   - **Nothing here writes `fahrtenbuch_trips`.** This plans a month as a
 *     proposal; §2's "create a planning representation and leave the original
 *     data alone" is satisfied by never issuing a write at all. The rides are
 *     read once, mapped into the engine's `PlanTripInput`, and that is the end
 *     of it.
 *
 * ## Why four screens and not `CompanyPlannerPage`'s five sections
 *
 * `CompanyPlannerPage`'s `new_month` mode is five progressive sections on one
 * scrolling page with no step navigation. It keeps working, untouched, for its
 * own pipeline (phases 1/3/4, a different block rule and a different owner
 * model). This is the requirement's own shape, and it closes three specific
 * gaps: the month list is built from the imports that exist rather than from a
 * static grid of twelve months times three years; the switch duration sits with
 * the drivers, where §1 puts it, instead of with the month; and the driver
 * selection has a confirm button instead of being a live set that re-plans on
 * every click.
 *
 * ## A figure from a read that failed is never shown
 *
 * Four reads feed a plan: the imports, the rides, the planning notes, and the
 * two driver columns the pool does not map. Each has its own failure flag, and
 * **a plan is not generated at all while any of them is set** — including the
 * two that would only change the outcome quietly rather than visibly:
 *
 *   - the notes, because a plan built without them can put a driver marked sick
 *     on a block, and a summary with no warning would be a claim that it did not;
 *   - `planning_priority` and `can_cover_other_drivers`, because they are the
 *     engine's tie-break and its coverage preference, so a plan built without
 *     them is a different plan with nothing on screen saying so.
 *
 * Once a plan exists it is entirely in memory, so nothing on screens 3 and 4
 * depends on a further read.
 */

/** 1–12, resolved by the caller: this list is module-level and `t` is a hook. */
const MONTH_KEYS: TranslationKey[] = [
  'doc.month.january', 'doc.month.february', 'doc.month.march', 'doc.month.april',
  'doc.month.may', 'doc.month.june', 'doc.month.july', 'doc.month.august',
  'doc.month.september', 'doc.month.october', 'doc.month.november', 'doc.month.december',
];

/** PostgREST caps a request at 1000 rows, so every list read is a batch loop. */
const BATCH_SIZE = 1000;

/**
 * Eight steps, because the owner asked to see the process and not its result
 * (01.10.2026). Three are new windows onto the same engine: the blocks before
 * anyone is assigned to them, what regenerating actually changed, and the shifts
 * each driver ends up with. No planning rule lives in any of them.
 */
const STEP_KEYS: TranslationKey[] = [
  'mplan.step1', 'mplan.step2', 'mplan.step3', 'mplan.step4',
  'mplan.step5', 'mplan.step6', 'mplan.step7', 'mplan.step8',
];

/** 1…8, named so a `setStep` cannot drift from the labels above. */
type PlanStep = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;

/** How many violations are listed before the rest are only counted. */
const VIOLATIONS_SHOWN = 10;

/**
 * §1's statuses plus `no_range`, which the requirement's six do not cover: a
 * driver whose rate or salary bounds are unusable has an unknown position, and
 * showing that as "below target" would invite somebody to hand them hours to fix
 * a number that was never computed (§14 wants the configuration error visible).
 */
const STATUS_KEYS: Record<PlanRowStatus, TranslationKey> = {
  in_range: 'mplan.status.inRange',
  below: 'mplan.status.below',
  above_cap: 'mplan.status.aboveCap',
  has_conflict: 'mplan.status.hasConflict',
  owner: 'mp.pool.owner',
  no_hours: 'mplan.status.noHours',
  no_range: 'mplan.status.noRange',
};

type StatusTone = 'neutral' | 'brand' | 'positive' | 'caution' | 'critical';

const STATUS_TONES: Record<PlanRowStatus, StatusTone> = {
  in_range: 'positive',
  below: 'caution',
  above_cap: 'critical',
  has_conflict: 'critical',
  owner: 'brand',
  no_hours: 'caution',
  no_range: 'caution',
};

/**
 * Every hard rule `validate.ts` can report broken. The rule gets a label; its
 * `detail` is printed beside it untranslated, because the engine writes that in
 * English with no message key and a violation is an engine-defect surface — the
 * assigner cannot produce one, so the block and driver ids in it are what
 * somebody would diagnose from. Translating the label without the detail is the
 * honest half: the operator learns which rule broke, and the detail stays exact.
 */
const VIOLATION_KEYS: Record<PlanViolation['rule'], TranslationKey> = {
  block_assigned_twice: 'mplan.violation.blockAssignedTwice',
  unknown_block: 'mplan.violation.unknownBlock',
  driver_not_in_pool: 'mplan.violation.driverNotInPool',
  driver_overlap: 'mplan.violation.driverOverlap',
  exceeds_hours_cap: 'mplan.violation.exceedsHoursCap',
  assigned_inside_exclusion: 'mplan.violation.assignedInsideExclusion',
  vehicle_switch_gap: 'mplan.violation.vehicleSwitchGap',
  pin_ignored: 'mplan.violation.pinIgnored',
  protected_trip_moved: 'mplan.violation.protectedTripMoved',
};

/** The rides the engine reads, and the original driver kept for the suggestion. */
interface PlanTripRow {
  id: string;
  car_id: string | null;
  car_identifier: string | null;
  start_at: string | null;
  end_at: string | null;
  trip_date: string;
  start_time: string | null;
  end_time: string | null;
  is_canceled: boolean | null;
  original_driver_name: string | null;
  original_driver_id: string | null;
  /** Copied from the import by the database. */
  is_simulated?: boolean;
}

/** The two planning columns `mapDriverRow` in the pool does not carry, and the staff number the hours summary prints. */
interface DriverPlanExtras {
  id: string;
  personalnummer: string | null;
  planning_priority: number | null;
  can_cover_other_drivers: boolean | null;
  // "All on the bank": plan to the full computed salary for the Uber business
  // month. salary_ratio is read here (not on the pool mapper, kept unchanged per
  // §1) because the full-salary target is computed from this month's income.
  planning_full_salary: boolean | null;
  salary_ratio: number | null;
}

/**
 * Everything one generated plan holds. Replaced whole, never patched.
 *
 * `drivers` is §13's snapshot — "save a snapshot of the driver values used in the
 * plan so later edits to the driver profile do not change an old plan's meaning".
 * Here it is a snapshot in memory, which is what makes "regenerate" honest: it
 * re-runs the assigner against the very salary, rate and cap the summary on
 * screen was computed from, not against whatever the drivers table says now. The
 * save step turns it into a stored snapshot.
 */
interface GeneratedPlan {
  blocks: PlanBlock[];
  availability: AvailabilityResult;
  /**
   * Null until the blocks have been shared out.
   *
   * Building the month's blocks and assigning drivers to them were one button
   * until 01.10.2026, which made the two stages that decide everything the two
   * nobody could inspect. They are two now: step 3 shows the blocks, step 4
   * shares them. The engine is unchanged — `buildBlocks` and `assignBlocks` were
   * already two pure calls — so what moved is when each runs, not what it does.
   */
  result: AssignResult | null;
  validation: ValidationResult | null;
  drivers: PlanDriverInput[];
  rejected: RejectedTrip[];
  overlaps: VehicleOverlap[];
  canceledCount: number;
  /** Rides read from the import, before anything was rejected or cancelled. */
  tripCount: number;
  switchMinutes: number;
  /** The minimum asked for, so step 3 can name it beside the blocks it produced. */
  minBlockMinutes: number;
  /** The maximum asked for, likewise. */
  maxBlockMinutes: number;
  /** Blocks the merge pass could not bring up to that minimum (§14), with why. */
  shortBlocks: { blockId: string; spanMinutes: number; reason: 'alone_on_day' | 'ceiling' }[];
  /** Blocks longer than the maximum that could not be split. */
  longBlocks: { blockId: string; spanMinutes: number }[];
  /** Rides given up to a handover, so step 3 can name every one of them. */
  handoverTrips: {
    tripId: string; blockId: string; vehicleId: string; startMs: number; endMs: number;
  }[];
  seed: number;
  /**
   * What the previous assignment looked like, so step 5 can say what changed.
   *
   * Regenerating only ever reaches the one flexible choice — the seeded
   * tie-break between drivers whose scores are **exactly** equal (§7 rule 9) —
   * so on a month with no ties it correctly produces an identical plan and a
   * button that reports nothing is indistinguishable from a broken one. That is
   * what the owner saw. Keeping the previous assignment is what lets the screen
   * say "nothing changed, and here is why" instead of nothing at all.
   */
  previousAssignments: AssignResult['assignments'] | null;
}

/**
 * The six figures a plan is judged on, as dictionary keys.
 *
 * Named here and not in the engine: `planQuality` is pure and must not reach the
 * dictionaries (CLAUDE.md, "the engines carry a key beside their text"). What the
 * engine returns is the field's NAME, and the screen turns it into words.
 */
const QUALITY_FIELD_KEYS: Record<PlanQualityField, TranslationKey> = {
  unassigned:     'mplan.quality.unassigned',
  pinConflicts:   'mplan.quality.pinConflicts',
  withoutHours:   'mplan.quality.withoutHours',
  belowMinimum:   'mplan.quality.belowMinimum',
  shortfallHours: 'mplan.quality.shortfallHours',
  excessHours:    'mplan.quality.excessHours',
};

/**
 * A quality difference as a figure a person reads.
 *
 * The four counting fields are whole blocks, pins or drivers; the two hour fields
 * are decimal hours and get the German comma, like every other hour on this
 * screen.
 */
function formatQualityDelta(cost: { field: PlanQualityField; by: number }): string {
  const hours = cost.field === 'shortfallHours' || cost.field === 'excessHours';
  return hours
    ? cost.by.toFixed(2).replace('.', ',')
    : String(Math.round(cost.by));
}

/** What regenerating did, measured against the assignment it replaced. */
interface RegenerationDiff {
  changed: { blockId: string; from: string | null; to: string | null }[];
  /** Blocks that were assigned before and after, to the same driver. */
  unchanged: number;
}

/**
 * Compares two assignments block by block.
 *
 * Pure, and a function rather than an inline reduce, because the screen's claim
 * ("nothing changed") is the thing the operator is being asked to believe.
 */
function diffAssignments(
  before: AssignResult['assignments'],
  after: AssignResult['assignments'],
): RegenerationDiff {
  const was = new Map(before.map(a => [a.blockId, a.driverId]));
  const now = new Map(after.map(a => [a.blockId, a.driverId]));
  const blockIds = new Set([...was.keys(), ...now.keys()]);

  const changed: RegenerationDiff['changed'] = [];
  let unchanged = 0;
  for (const blockId of blockIds) {
    const from = was.get(blockId) ?? null;
    const to = now.get(blockId) ?? null;
    if (from === to) unchanged += 1;
    else changed.push({ blockId, from, to });
  }
  return { changed, unchanged };
}

/**
 * Reads every row of a query in 1000-row batches.
 *
 * The caller awaits the query itself and hands back the plain answer, so no
 * PostgREST builder type crosses this boundary. A batch that comes back with an
 * error, or with no data at all, **throws** — the caller's catch then sets that
 * read's own failure flag. Treating a failed batch as "the end of the list"
 * would return a silently truncated month, which is the worst outcome here:
 * every figure downstream would be plausible and wrong.
 */
async function fetchAll<Row>(
  page: (from: number, to: number) => Promise<{ data: unknown[] | null; error: unknown }>,
): Promise<Row[]> {
  const all: Row[] = [];
  let offset = 0;
  while (true) {
    const { data, error } = await page(offset, offset + BATCH_SIZE - 1);
    if (error || !data) throw error ?? new Error('read returned no rows');
    all.push(...(data as Row[]));
    if (data.length < BATCH_SIZE) break;
    offset += BATCH_SIZE;
  }
  return all;
}

/** Decimal hours, German, two places. Never fed back into arithmetic. */
function hoursText(value: number | null | undefined): string {
  return value == null ? '—' : formatNumber(value, 2);
}

/*
 * Instants as the operator reads them, and never anything else.
 *
 * Local, always: `toISOString` would shift a 00:15 shift onto the previous day,
 * which is the defect this product has already paid for more than once. Display
 * only — no figure here is fed back into arithmetic, and every duration on these
 * screens comes from the block's own stored minutes, not from re-subtracting
 * these two.
 */
function dateText(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()}`;
}

/**
 * The end of a free window, with its date when that is not the start's.
 *
 * A window ending at the next local midnight prints **24:00**, because `00:00`
 * beside a start of `00:00` reads as a window of no length — which is exactly how
 * a whole free day appeared on screen until 04.10.2026. Any other end on a later
 * date carries that date.
 */
function windowEndText(startMs: number, endMs: number): string {
  const sameDay = new Date(startMs).toDateString() === new Date(endMs).toDateString();
  if (sameDay) return timeText(endMs);
  const atMidnight = new Date(endMs).getHours() === 0 && new Date(endMs).getMinutes() === 0;
  // One minute back lands on the previous day, which is the day the window belongs
  // to — so "24:00" is written against the start's date rather than the next one's.
  return atMidnight && new Date(endMs - 60_000).toDateString() === new Date(startMs).toDateString()
    ? '24:00'
    : dateTimeText(endMs);
}

/** Decimal hours with a German comma, for a figure a person reads rather than sums. */
function formatHours(hours: number): string {
  return hours.toFixed(1).replace('.', ',');
}

function timeText(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function dateTimeText(ms: number): string {
  return `${dateText(ms)} ${timeText(ms)}`;
}

/** A signed deviation, with the sign spelled out when there is a surplus. */
function deviationText(value: number | null | undefined): string {
  if (value == null) return '—';
  const text = formatNumber(value, 2);
  return value > 0 ? `+${text}` : text;
}

export default function MonthlyPlanPage() {
  const { effectiveCompanyId: companyId } = useSuperAdmin();
  const { can } = useCompanyScope();
  const { t, language } = useTranslation();

  const [step, setStep] = useState<PlanStep>(1);

  /*
   * Saving, which until now did not happen at all.
   *
   * `20260930100000` shipped the four tables, both RPCs, the partial unique
   * index that enforces one confirmed plan per month and an advisory lock — and
   * nothing called them. So this screen said *Planung fertig* over a
   * `monthly_plans` table holding zero rows, §10's planned Fahrtenbuch could
   * never be built (it reads the import's original rows through a saved plan's
   * id), and the one-plan-per-month rule applied to nothing.
   *
   * `saveState` is `null` until the operator confirms. A refusal keeps the draft
   * id so the replace choice acts on **that** draft rather than writing a second
   * one, and `pendingReplace` is what the §9 dialog is waiting on.
   */
  const [saving, setSaving] = useState(false);
  const [saveState, setSaveState] = useState<(ConfirmResult & { planId?: string }) | null>(null);
  const [pendingReplace, setPendingReplace] = useState<string | null>(null);
  /**
   * The id the database gave this plan, which the documents need.
   *
   * `storedPlanFromGenerated` always answers `id: null` and `status: 'draft'`,
   * and rightly: it projects a plan that exists only in memory and cannot invent
   * an id. But without carrying the id back, the documents step would receive a
   * saved plan still claiming to be unsaved, and **§10's Fahrtenbuch would go on
   * refusing** — it builds from the import's original rows reached through a
   * saved plan's id, so `null` there is the same refusal as never having saved.
   * The browser walk on staging was written to catch exactly this, and did.
   */
  const [savedPlanId, setSavedPlanId] = useState<string | null>(null);

  /**
   * The company's own name for the payroll summary's letterhead.
   *
   * `legal_company_name` first: that document goes to a Steuerberater, who needs
   * the registered name rather than the trading one. The plan itself carries no
   * name — the §13 snapshot is about drivers — so this is the one figure on
   * those documents that does not come from it, and it is passed in rather than
   * fetched inside a builder, which reads the stored plan and nothing else.
   */
  const { settings: companySettings } = useCompanySettings();
  const companyName =
    companySettings?.legal_company_name?.trim() || companySettings?.company_name?.trim() || undefined;
  const [plan, setPlan] = useState<GeneratedPlan | null>(null);

  // ── Screen 1: the imports, and the months they make plannable ─────────────
  const [importRows, setImportRows] = useState<PlanImportRow[] | null>(null);
  const [importsLoading, setImportsLoading] = useState(false);
  const [importsFailed, setImportsFailed] = useState(false);
  const [monthKey, setMonthKey] = useState('');
  const [importId, setImportId] = useState('');

  useEffect(() => {
    if (!companyId) {
      setImportRows(null);
      return;
    }
    let cancelled = false;
    setImportsLoading(true);
    setImportsFailed(false);
    (async () => {
      try {
        const { data, error } = await supabase
          .from('fahrtenbuch_imports')
          .select('id, month, year, file_name, imported_at, row_count, status')
          .eq('company_id', companyId)
          .order('imported_at', { ascending: false });
        // postgrest-js reports a refusal and an unreachable database the same
        // way, as `{ data: null, error }`, so this one branch covers both.
        if (error || !data) throw error ?? new Error('no rows');
        if (!cancelled) setImportRows(data as PlanImportRow[]);
      } catch {
        if (!cancelled) {
          // An empty list would read as "no month can be planned", which is a
          // claim. The failure is shown instead and no month is offered.
          setImportRows(null);
          setImportsFailed(true);
        }
      } finally {
        if (!cancelled) setImportsLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [companyId]);

  const plannable = useMemo(
    () => (importRows ? plannableMonths(importRows) : null),
    [importRows],
  );

  const selectedMonth = useMemo(
    () => plannable?.months.find(m => m.key === monthKey) ?? null,
    [plannable, monthKey],
  );

  // The newest month and its newest import, and only while the operator has not
  // chosen: a choice that is still valid is never overwritten.
  useEffect(() => {
    if (!plannable || plannable.months.length === 0) return;
    if (plannable.months.some(m => m.key === monthKey)) return;
    setMonthKey(plannable.months[0].key);
  }, [plannable, monthKey]);

  useEffect(() => {
    if (!selectedMonth) return;
    if (selectedMonth.imports.some(i => i.id === importId)) return;
    setImportId(selectedMonth.imports[0].id);
  }, [selectedMonth, importId]);

  const monthLabel = useCallback(
    (year: number, month: number) => `${t(MONTH_KEYS[month - 1])} ${year}`,
    [t],
  );

  const selectedImport = useMemo(
    () => selectedMonth?.imports.find(i => i.id === importId) ?? null,
    [selectedMonth, importId],
  );

  // ── Screen 1 → 2: the rides of the chosen import ──────────────────────────
  const [trips, setTrips] = useState<PlanTripRow[] | null>(null);
  const [tripsLoading, setTripsLoading] = useState(false);
  const [tripsFailed, setTripsFailed] = useState(false);
  // The trips a driver note refers to. Read with the rides, so a plan never starts
  // from rides whose protection is unknown.
  const [protectedTripIds, setProtectedTripIds] = useState<ReadonlySet<string>>(new Set());

  const loadTrips = async () => {
    if (!companyId || !importId) return;
    setTripsLoading(true);
    setTripsFailed(false);
    setTrips(null);
    setPlan(null);
    try {
      const rows = await fetchAll<PlanTripRow>(async (from, to) =>
        await supabase
          .from('fahrtenbuch_trips')
          .select(
            'id, car_id, car_identifier, start_at, end_at, trip_date, start_time, end_time, is_canceled, original_driver_name, original_driver_id, is_simulated',
          )
          .eq('company_id', companyId)
          .eq('import_id', importId)
          .order('id', { ascending: true })
          .range(from, to),
      );
      const protectedIndex = await loadProtectedTripIndex(supabase, companyId);
      setProtectedTripIds(new Set(protectedIndex.keys()));
      setTrips(rows);
      setStep(2);
    } catch {
      // No rides means no plan, and the screen says which read failed rather
      // than moving on to a driver list that could plan nothing.
      setTripsFailed(true);
    } finally {
      setTripsLoading(false);
    }
  };

  // §1: the drivers already in the Fahrtenbuch are pre-selected as a suggestion.
  // The pool does the matching itself, by id or normalised name; this only hands
  // it what the file says.
  const originalDriverNames = useMemo(
    () => [...new Set((trips ?? []).map(r => r.original_driver_name ?? '').filter(Boolean))],
    [trips],
  );
  const originalDriverIds = useMemo(
    () => [...new Set((trips ?? []).map(r => r.original_driver_id ?? '').filter(Boolean))],
    [trips],
  );

  // ── Screen 2: the drivers, and the switch duration §1 puts beside them ────
  const [selectedDriverIds, setSelectedDriverIds] = useState<Set<string>>(new Set());
  const [poolDrivers, setPoolDrivers] = useState<PlanningDriver[]>([]);
  const [switchText, setSwitchText] = useState(String(DEFAULT_VEHICLE_SWITCH_BUFFER_MINUTES));
  const [minBlockText, setMinBlockText] = useState(String(DEFAULT_MIN_BLOCK_MINUTES));
  const [maxBlockText, setMaxBlockText] = useState(String(DEFAULT_MAX_BLOCK_MINUTES));

  /**
   * Split a block that is too long by widening a gap it already has, so two
   * drivers can share it.
   *
   * **Off by default, and that is the decision not the default.** The split gives
   * up the rides that fall inside the handover — nobody is driving while the car
   * changes hands — and giving up a ride is a decision about a month's revenue.
   * Measured on real data: exactly one ride per split, which is the floor rather
   * than a figure that can be tuned down.
   */
  const [splitLongBlocks, setSplitLongBlocks] = useState(false);

  /** 0 is a legal value for both, and means "no minimum" / "split at every gap". */
  const wholeMinutes = (text: string): number | null => {
    const trimmed = text.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const value = Number(trimmed);
    return Number.isSafeInteger(value) ? value : null;
  };

  // 0 is a legal switch duration and means "split at every gap" (§3 asks for the
  // shortest blocks), so it is not read as "unset".
  const switchMinutes = useMemo(() => wholeMinutes(switchText), [switchText]);

  /**
   * The shortest block the plan may offer a driver.
   *
   * The owner asked for it on 01.10.2026: the gap rule alone cuts a quiet day into
   * fifteen-minute blocks, and nobody can be sent out on a fifteen-minute shift.
   * It sits beside the switch duration rather than on step 1 because both shape
   * the blocks and both have to be settled before step 3 builds them. 0 means no
   * minimum, which is §3 on its own.
   */
  const minBlockMinutes = useMemo(() => wholeMinutes(minBlockText), [minBlockText]);

  /**
   * The longest block the merge may produce.
   *
   * The owner asked for it an hour after the minimum, having read the first screen
   * the minimum produced: a ten-hour block of which six hours were idle, built by
   * the merge chaining short runs across a quiet day. It bounds that merge, and
   * since `splitLongBlocks` it is also the threshold above which a block is split
   * -- but only with that switch on. Off, a longer block stays whole and is
   * reported. 0 means no threshold.
   *
   * It is a threshold and not a cap, which is what the labels now say: a block
   * can end up over it (nothing is cut without the switch) and under the short
   * threshold (a block alone on its day has nothing to merge with).
   */
  const maxBlockMinutes = useMemo(() => wholeMinutes(maxBlockText), [maxBlockText]);

  const [generating, setGenerating] = useState(false);
  const [notesFailed, setNotesFailed] = useState(false);
  const [extrasFailed, setExtrasFailed] = useState(false);
  // Driver id to the number from the driver file; the monthly hours summary prints it and never an id.
  const [personalnummerByDriverId, setPersonalnummerByDriverId] = useState<ReadonlyMap<string, string>>(new Map());

  // Any change to the inputs a plan was built from invalidates it, so screen 3
  // can never show a summary of a selection or a switch duration other than the
  // one screen 2 currently holds.
  useEffect(() => {
    setPlan(null);
  }, [selectedDriverIds, switchMinutes, minBlockMinutes, maxBlockMinutes, splitLongBlocks]);

  const generate = async (seed: number) => {
    if (!companyId || !trips || !selectedMonth) return;
    setGenerating(true);
    setNotesFailed(false);
    setExtrasFailed(false);
    try {
      const monthFirstDay = `${selectedMonth.year}-${String(selectedMonth.month).padStart(2, '0')}-01`;
      // One day before the earliest ride in the import — see
      // `notesQueryFromDate`, which is where that bound is derived and tested.
      const notesFrom = notesQueryFromDate(
        trips.map(r => r.trip_date),
        monthFirstDay,
      );

      // Both note behaviours, which is the gap §6 names: the existing pipeline
      // filters `exclude_from_plan` server-side, so a mandatory inclusion never
      // reaches it and the contradiction between the two cannot be observed.
      // `car_id` has been on the table since 20260928120000 and narrows a
      // mandatory claim to one vehicle's blocks.
      //
      // The date bound is one-sided on purpose: a note whose `end_date` is set
      // ends its window there (`noteExclusionIntervals`: `endDate = end_date ??
      // startDate`), so one that ended before the first day a block can touch
      // cannot overlap this month. A note with no `end_date` is fetched whatever
      // its dates say and left for the engine. Too wide only costs rows; too
      // narrow drops a constraint silently, which is the wrong direction to be
      // wrong in. `buildAvailability` decides by window overlap, on instants.
      let notes: PlanNote[];
      try {
        notes = await fetchAll<PlanNote>(async (from, to) =>
          await supabase
            .from('driver_notes')
            .select(
              'id, driver_id, note_type, note_text, note_planning_behavior, is_full_day, start_date, end_date, note_date, start_time, end_time, car_id',
            )
            .eq('company_id', companyId)
            .neq('note_planning_behavior', 'neutral')
            .or(`end_date.is.null,end_date.gte.${notesFrom}`)
            .order('id', { ascending: true })
            .range(from, to),
        );
      } catch {
        setNotesFailed(true);
        return;
      }

      // The pool's `mapDriverRow` does not carry these two, and the pool is
      // reused unchanged (§1), so they are read here rather than by widening it.
      let extras: DriverPlanExtras[];
      try {
        extras = await fetchAll<DriverPlanExtras>(async (from, to) =>
          await supabase
            .from('drivers')
            .select('id, personalnummer, planning_priority, can_cover_other_drivers, planning_full_salary, salary_ratio')
            .eq('company_id', companyId)
            .order('id', { ascending: true })
            .range(from, to),
        );
      } catch {
        setExtrasFailed(true);
        return;
      }
      const extraById = new Map(extras.map(e => [e.id, e]));
      setPersonalnummerByDriverId(new Map(extras.flatMap(e => (e.personalnummer?.trim() ? [[e.id, e.personalnummer.trim()] as [string, string]] : []))));

      // Drivers set to "full salary / all on the bank" plan to exactly their
      // full computed salary for the Uber business month, so Min = Max = that
      // salary. Rule preserved: salary = (Umsatz + Aktionen) * salary_ratio +
      // Trinkgeld (utils/salaryDue.ts), over the business month (Monday-owns-the-
      // month, utils/weekCalculations.ts). Read-only; fahrtenbuch_trips untouched.
      const fullSalaryByDriverId = new Map<string, number>();
      if (extras.some(e => e.planning_full_salary && selectedDriverIds.has(e.id))) {
        const { start, end } = getBusinessMonthRange(selectedMonth.month - 1, selectedMonth.year);
        const ymd = (d: Date) =>
          `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
        let income: { driver_name: string; type: string; amount: number }[];
        try {
          income = await fetchAll<{ driver_name: string; type: string; amount: number }>(async (from, to) =>
            await supabase
              .from('income')
              .select('driver_name, type, amount')
              .eq('company_id', companyId)
              .gte('date', ymd(start))
              .lte('date', ymd(end))
              .order('id', { ascending: true })
              .range(from, to),
          );
        } catch {
          // Part of the driver-planning read; surfaced by the same alert as the
          // extras load rather than inventing a second failure state.
          setExtrasFailed(true);
          return;
        }
        for (const d of poolDrivers) {
          const extra = extraById.get(d.id);
          if (!extra?.planning_full_salary || !selectedDriverIds.has(d.id)) continue;
          const rows = income.filter(r => r.driver_name === d.name);
          const revenue = sumIncomeAmount(rows, ['umsatz', 'aktionen']);
          const tips = sumIncomeAmount(rows, ['trinkgeld']);
          const { amountDue } = calcSalaryFromIncome({ revenue, tips, salaryRatio: extra.salary_ratio });
          fullSalaryByDriverId.set(d.id, amountDue);
        }
      }

      const engineTrips: PlanTripInput[] = trips.map(r => ({
        id: r.id,
        vehicleId: r.car_id,
        vehicleIdentifier: r.car_identifier,
        startAt: r.start_at,
        endAt: r.end_at,
        tripDate: r.trip_date,
        startTime: r.start_time,
        endTime: r.end_time,
        isCanceled: r.is_canceled ?? false,
        originalDriverName: r.original_driver_name,
        originalDriverId: r.original_driver_id,
        ...(protectedTripIds.has(r.id) ? { protectedTripOwner: r.original_driver_id ?? null } : {}),
      }));

      const engineDrivers: PlanDriverInput[] = poolDrivers
        .filter(d => selectedDriverIds.has(d.id))
        .map(d => {
          const extra = extraById.get(d.id);
          // Min = Max = the full computed salary when the driver is "all on the
          // bank"; otherwise the stored range. 0 (no income that month) is a real
          // target of zero, so `?? ` only falls back when the flag is off (null).
          const fullSalary = extra?.planning_full_salary ? (fullSalaryByDriverId.get(d.id) ?? 0) : null;
          return {
            id: d.id,
            name: d.name,
            isOwner: d.employment_type === 'company_owner',
            minSalary: fullSalary ?? d.planning_min_salary,
            maxSalary: fullSalary ?? d.planning_max_salary,
            hourlyRate: d.planning_hourly_rate,
            planningPriority: extra?.planning_priority ?? null,
            canCoverOtherDrivers: extra?.can_cover_other_drivers ?? null,
          };
        });

      const minutes = switchMinutes ?? 0;

      // Blocks only. Nobody is assigned to anything yet — that is step 4, and
      // keeping it a separate press is the whole point of the eight steps: the
      // operator sees what the month was cut into before seeing who got it.
      const built = buildBlocks(engineTrips, {
        switchMinutes: minutes,
        minBlockMinutes: minBlockMinutes ?? 0,
        maxBlockMinutes: maxBlockMinutes ?? 0,
        splitLongBlocks,
      });
      const availability = buildAvailability(notes, built.blocks, selectedDriverIds);

      setPlan({
        blocks: built.blocks,
        availability,
        result: null,
        validation: null,
        drivers: engineDrivers,
        rejected: built.rejected,
        overlaps: built.overlaps,
        canceledCount: built.canceledCount,
        tripCount: trips.length,
        switchMinutes: minutes,
        minBlockMinutes: minBlockMinutes ?? 0,
        maxBlockMinutes: maxBlockMinutes ?? 0,
        shortBlocks: built.shortBlocks,
        longBlocks: built.longBlocks,
        handoverTrips: built.handoverTrips,
        seed,
        previousAssignments: null,
      });
      setStep(3);
    } finally {
      setGenerating(false);
    }
  };

  /**
   * §1's regenerate: same month, same drivers, same switch duration, same rules.
   * Nothing is re-read and the blocks and the availability are reused, so the
   * only thing that moves is the seed — which `assign.ts` lets reach the
   * tie-break between candidates that already passed every hard rule, and
   * nothing else (§7 rule 9, criterion 14).
   */
  /**
   * One assignment pass over blocks that already exist.
   *
   * Shared by step 4 (share them out) and step 5 (do it again with a new seed),
   * because they are the same computation and splitting them would be two
   * places for one rule. `seed` is the only difference, and §7 rule 9 bounds
   * what it may reach: the tie-break between drivers whose scores are exactly
   * equal, and nothing else.
   */
  const runAssignment = (seed: number) => {
    if (!plan) return;
    // Any new assignment invalidates the saved plan's id: it described a
    // different arrangement. Without clearing, the documents would be built from
    // one assignment and labelled with another's id, and §10's Fahrtenbuch —
    // which overlays planned drivers onto the imported rows — would silently
    // overlay the wrong ones.
    setSavedPlanId(null);
    setSaveState(null);
    setPendingReplace(null);

    const result = assignBlocks(plan.blocks, plan.drivers, plan.availability, {
      switchMinutes: plan.switchMinutes,
      seed,
    });
    const validation = validatePlan({
      blocks: plan.blocks,
      drivers: plan.drivers,
      availability: plan.availability,
      result,
      switchMinutes: plan.switchMinutes,
      rejectedTrips: plan.rejected,
      sourceOverlaps: plan.overlaps,
    });
    setPlan({
      ...plan,
      result,
      validation,
      seed,
      // What it replaced, so step 5 can say what moved. Null on the first pass:
      // there is nothing to compare a first assignment against.
      previousAssignments: plan.result ? plan.result.assignments : null,
    });
  };

  /** Step 4: share the blocks out for the first time. */
  const shareToDrivers = () => {
    if (!plan) return;
    runAssignment(plan.seed);
    setStep(4);
  };

  /**
   * Step 5: do it again, and actually produce a different distribution.
   *
   * The owner reported this button three times. It was never broken: the seed
   * reached only the tie-break between EXACTLY equal scores, and on a month whose
   * drivers have different salaries no two scores tie, so pressing it correctly
   * returned the identical plan. A control that reports nothing is
   * indistinguishable from one that does nothing.
   *
   * `searchAssignments` varies the order blocks are offered to the greedy pass —
   * a choice the requirement leaves open — tries a dozen seeds, scores each plan
   * and keeps the best, with the plan on screen among the candidates so the
   * answer is never worse than what it replaces. Measured on a fortnight with
   * three different drivers: eight seeds, eight distinct plans, one identical
   * quality, 24 of 28 blocks moved.
   *
   * Nothing is relaxed. §7's nine hard rules are asked per (driver, block) pair
   * whatever order the pairs arrive in, and §5's pins still run first.
   */
  const regenerate = () => {
    if (!plan?.result) return;

    setSavedPlanId(null);
    setSaveState(null);
    setPendingReplace(null);

    const found = searchAssignments(plan.blocks, plan.drivers, plan.availability, {
      switchMinutes: plan.switchMinutes,
      current: { seed: plan.seed, result: plan.result },
    });

    const validation = validatePlan({
      blocks: plan.blocks,
      drivers: plan.drivers,
      availability: plan.availability,
      result: found.result,
      switchMinutes: plan.switchMinutes,
      rejectedTrips: plan.rejected,
      sourceOverlaps: plan.overlaps,
    });

    setPlan({
      ...plan,
      result: found.result,
      validation,
      seed: found.seed,
      previousAssignments: plan.result.assignments,
    });
    setSearchReport({
      tried: found.tried,
      equallyGood: found.equallyGood,
      differs: found.differs,
      cost: found.cost,
    });
    setStep(5);
  };

  /**
   * A block as "B-DEMO-1 · 05.10.2026 08:23", for the lines that name one.
   *
   * The id is `vehicleId|startMs` and reads as a uuid beside an epoch, so it is
   * never shown. The vehicle's own plate comes first where the fleet table has
   * one — `buildBlocks` sets `vehicleId` to `car_id` when the car is in the fleet
   * and to `car_identifier` only when it is not, so the identifier is the
   * readable half whenever both exist.
   */
  const blockLabel = useCallback(
    (blockId: string): string => {
      const block = plan?.blocks.find(b => b.id === blockId);
      if (!block) return blockId;
      return `${block.vehicleIdentifier ?? block.vehicleId} · ${dateTimeText(block.startMs)}`;
    },
    [plan],
  );

  /**
   * A driver's name from their id, for the steps that print one.
   *
   * The plan's own driver list, never a second read: the summary, the shifts and
   * the regeneration diff must all name the same person the assigner named.
   */
  const driverNameOf = useCallback(
    (id: string | null): string | null =>
      (id ? plan?.drivers.find(d => d.id === id)?.name ?? id : null),
    [plan],
  );

  /** A finding's ids as a person reads them. An id the plan no longer knows is never printed. */
  const findingContext = useMemo<PlanMessageContext>(() => ({
    t,
    driverName: driverId => plan?.drivers.find(d => d.id === driverId)?.name ?? t('mplan.finding.unknownDriver'),
    blockLabel: blockId => (blockId && plan?.blocks.some(b => b.id === blockId)
      ? blockLabel(blockId)
      : t('mplan.finding.unknownBlock')),
    vehicleLabel: vehicleId => plan?.blocks.find(b => b.vehicleId === vehicleId)?.vehicleIdentifier ?? null,
  }), [t, blockLabel, plan]);

  /**
   * Step 3's table: the blocks as the engine built them.
   *
   * Every figure is the block's own — `spanMinutes` is its wall-clock length and
   * `rideMinutes` the sum of its rides, and §3 keeps them apart because the
   * difference is idle time that must never be priced as worked. This screen
   * shows both and subtracts them for display only.
   */
  const blockRows: BlockRow[] = useMemo(
    () => (plan?.blocks ?? []).map(b => ({
      id: b.id,
      vehicle: b.vehicleIdentifier ?? b.vehicleId,
      startMs: b.startMs,
      endMs: b.endMs,
      spanMinutes: b.spanMinutes,
      rideMinutes: b.rideMinutes,
      idleMinutes: Math.max(0, b.spanMinutes - b.rideMinutes),
      rides: b.trips.length,
    })),
    [plan],
  );

  /**
   * Step 7: the same assigned blocks, grouped by driver instead of by vehicle.
   *
   * A view and not a computation — it reads `result.assignments` and the blocks
   * they name. Every driver the plan selected appears, including those with no
   * shift, because a driver missing from this list reads as a driver who is not
   * in the month.
   */
  const driverShifts = useMemo(() => {
    if (!plan?.result) return [];
    const blockById = new Map(plan.blocks.map(b => [b.id, b]));
    const byDriver = new Map<string, typeof plan.blocks>();
    for (const a of plan.result.assignments) {
      const block = blockById.get(a.blockId);
      if (!block) continue;
      const list = byDriver.get(a.driverId);
      if (list) list.push(block);
      else byDriver.set(a.driverId, [block]);
    }
    return plan.drivers.map(d => {
      const blocks = (byDriver.get(d.id) ?? []).slice().sort((x, y) => x.startMs - y.startMs);
      return {
        driverId: d.id,
        driverName: d.name,
        totalHours: blocks.reduce((n, b) => n + b.spanMinutes, 0) / 60,
        shifts: blocks.map(b => ({
          id: b.id,
          startMs: b.startMs,
          endMs: b.endMs,
          vehicle: b.vehicleIdentifier ?? b.vehicleId,
          spanMinutes: b.spanMinutes,
        })),
      };
    });
  }, [plan]);

  /**
   * What the last search looked at, so step 5 can say how hard it tried.
   *
   * Separate from the diff: the diff says what moved, this says how many
   * alternatives were examined and how many were equally good. "Nothing moved" is
   * a very different statement when one plan was tried and when twelve were.
   */
  const [searchReport, setSearchReport] = useState<
    {
      tried: number;
      equallyGood: number;
      differs: boolean;
      /** What the offered alternative costs, or null when it costs nothing. */
      cost: { field: PlanQualityField; by: number } | null;
    } | null
  >(null);

  /** What the last regeneration changed, or null before one has run. */
  const regenerationDiff = useMemo(
    () => (plan?.result && plan.previousAssignments
      ? diffAssignments(plan.previousAssignments, plan.result.assignments)
      : null),
    [plan],
  );

  /**
   * When the owner is free, over the whole month (the owner's request,
   * 03.10.2026). A view only: it assigns nothing and moves nothing.
   *
   * Null until the blocks have been shared out and while the company has no
   * owner — a "free time" panel for nobody is noise, and `isOwner` comes from
   * `employment_type`, which many companies never set.
   */
  const ownerFree = useMemo(() => {
    if (!plan?.result) return null;
    const owner = plan.result.driverStates.find(s => s.driver.isOwner);
    if (!owner) return null;
    const mine = new Set(plan.result.assignments
      .filter(a => a.driverId === owner.driver.id)
      .map(a => a.blockId));
    // `switchMinutes ?? 0`: with no switch duration set there is no floor, so
    // every gap counts as free — which is what "the operator has not told us how
    // long a change takes" honestly means, rather than inventing a default.
    return ownerFreeTime(plan.blocks, plan.blocks.filter(b => mine.has(b.id)), switchMinutes ?? 0);
  }, [plan, switchMinutes]);

  // Empty until the blocks have been shared out. Between steps 3 and 4 there is
  // no assignment, so there are no per-driver rows and no warnings about one —
  // that is the truth of that moment, not a case to defend against.
  const summaryRows = useMemo(
    () => (plan?.result && plan.validation
      ? buildPlanSummaryRows(plan.result, plan.validation)
      : []),
    [plan],
  );
  const warningGroups = useMemo(
    () => (plan?.validation ? groupWarnings(plan.validation) : []),
    [plan],
  );

  const mayConfirm = can('documents', 'edit');
  const confirmable = plan?.validation?.confirmable === true && mayConfirm;

  const pricedRows = useMemo(
    () => summaryRows.filter(r => r.estimatedSalaryCents != null),
    [summaryRows],
  );

  // ── Screen 3 → 4: the plan in the shape the three documents read ──────────
  //
  // §12 and criterion 22: every total in every document comes from one plan. The
  // projection is column for column the four tables of
  // `20260930100000_monthly_plan.sql`, so when §9's save and confirm step is
  // wired this screen reads those rows back and hands the **same object** to the
  // same builders — the documents do not change. Handing them the engine's
  // `PlanBlock[]` instead would have to be rewritten then, and a rewritten
  // document contract is how one document comes to have two builders, which is
  // the defect the existing Stundennachweis pipeline already has.
  //
  // `PlanBlockTrip` carries the original driver's name but not the id, so the id
  // cannot be recovered from the blocks; §2 asks for it to be kept, so it comes
  // from the rides this plan was built from. `loadTrips` clears the plan, and any
  // change to the selection or the switch duration clears it too, so `trips` and
  // `plan` can never describe two different months.
  const originalDriverIdByTrip = useMemo(
    // `as const` makes each entry a tuple; without it `.map` infers
    // `(string | null)[]` and the Map constructor does not accept it.
    () => new Map((trips ?? []).map(r => [r.id, r.original_driver_id] as const)),
    [trips],
  );

  const storedPlan = useMemo(() => {
    // A plan with no assignment cannot be projected: every document is about who
    // drives what, and `storedPlanFromGenerated` has no honest answer before
    // step 4. Null here is what keeps steps 3 and 4 from rendering documents.
    if (!plan?.result || !plan.validation || !selectedMonth || !companyId) return null;
    const projected = storedPlanFromGenerated({
      companyId,
      year: selectedMonth.year,
      month: selectedMonth.month,
      importId: importId || null,
      switchMinutes: plan.switchMinutes,
      generation: plan.seed,
      blocks: plan.blocks,
      drivers: plan.drivers,
      result: plan.result,
      warnings: plan.validation.warnings,
      selectedDriverIds,
      // The rides decide: any simulated ride puts the marker on every document.
      simulated: (trips ?? []).some(r => r.is_simulated === true),
      originalDriverIdByTrip,
    });
    // Saved and confirmed, or not yet — and the documents must be told which.
    // A plan with no id is a true draft and every document should see it as one.
    return savedPlanId
      ? { ...projected, id: savedPlanId, status: 'confirmed' as const }
      : projected;
  }, [plan, selectedMonth, companyId, importId, selectedDriverIds, originalDriverIdByTrip,
      savedPlanId, trips]);

  /**
   * Writes the plan and confirms it, then moves to the documents.
   *
   * Two RPC calls and not one, because they are two transactions by design: the
   * save takes the month's advisory lock, writes and releases it, and the
   * confirm takes it again to re-derive §7's rules against the **stored** rows
   * rather than against whatever this page still holds. That second check is the
   * one the confirm button's own comment says still has to happen.
   *
   * The screen does not advance on a refusal. `plan_exists` is the one refusal
   * with a choice behind it (§9's "replace the month's plan?"), so it opens that
   * dialog instead of reporting an error.
   */
  const saveAndConfirm = useCallback(async (replace: boolean) => {
    if (!storedPlan) return;
    setSaving(true);
    setPendingReplace(null);
    try {
      const result = await savePlanAndConfirm(supabase, storedPlan, { replace });
      setSaveState(result);
      if (result.ok) {
        setSavedPlanId(result.planId);
        // Step 7: the shifts, which is what the operator reads before handing
        // anything over. The documents are step 8, one press further.
        setStep(7);
      } else if (result.reason === 'plan_exists' && result.planId) {
        setPendingReplace(result.planId);
      }
    } finally {
      setSaving(false);
    }
  }, [storedPlan]);

  /**
   * Every read a plan depends on. The four are already the condition for a plan
   * existing at all, so on screen 4 they are false by construction — passing them
   * anyway is what keeps the rule ("a figure whose load failed is not shown and
   * not exported") true if a later slice loads anything else here.
   */
  const anyReadFailed = importsFailed || tripsFailed || notesFailed || extrasFailed;

  // ── Presentation ──────────────────────────────────────────────────────────

  /** One row of step 3's table. Named so `DataTable`'s column type can bind. */
  type BlockRow = {
    id: string; vehicle: string; startMs: number; endMs: number;
    spanMinutes: number; rideMinutes: number; idleMinutes: number; rides: number;
  };
  /** One row of step 7's per-driver table. */
  type ShiftRow = {
    id: string; startMs: number; endMs: number; vehicle: string; spanMinutes: number;
  };

  const blockColumns: DataTableColumn<BlockRow>[] = useMemo(
    () => [
      { id: 'vehicle', header: t('mplan.blocks.colVehicle'), value: r => r.vehicle,
        sortable: true },
      { id: 'start', header: t('mplan.blocks.colStart'), value: r => r.startMs,
        sortable: true, cell: r => <span className="tabular-nums">{dateTimeText(r.startMs)}</span> },
      { id: 'end', header: t('mplan.blocks.colEnd'), value: r => r.endMs,
        cell: r => <span className="tabular-nums">{dateTimeText(r.endMs)}</span> },
      { id: 'span', header: t('mplan.blocks.colSpan'), kind: 'number', value: r => r.spanMinutes,
        cell: r => <span className="tabular-nums">{hoursText(r.spanMinutes / 60)}</span> },
      { id: 'rides', header: t('mplan.blocks.colRides'), kind: 'number', value: r => r.rides,
        hideBelow: 'sm' },
      // Idle time, shown because §3 keeps it apart from worked time and a block
      // that is mostly waiting is the one an operator wants to see.
      { id: 'idle', header: t('mplan.blocks.colIdle'), kind: 'number', hideBelow: 'md',
        value: r => r.idleMinutes,
        cell: r => <span className="tabular-nums">{hoursText(r.idleMinutes / 60)}</span> },
    ],
    [t],
  );

  const shiftColumns: DataTableColumn<ShiftRow>[] = useMemo(
    () => [
      { id: 'date', header: t('mplan.shifts.colDate'), value: r => r.startMs,
        cell: r => <span className="tabular-nums">{dateText(r.startMs)}</span> },
      { id: 'from', header: t('mplan.shifts.colFrom'), value: r => r.startMs,
        cell: r => <span className="tabular-nums">{timeText(r.startMs)}</span> },
      { id: 'to', header: t('mplan.shifts.colTo'), value: r => r.endMs,
        cell: r => <span className="tabular-nums">{timeText(r.endMs)}</span> },
      { id: 'vehicle', header: t('mplan.shifts.colVehicle'), value: r => r.vehicle,
        hideBelow: 'sm' },
      { id: 'hours', header: t('mplan.shifts.colHours'), kind: 'number',
        value: r => r.spanMinutes,
        cell: r => <span className="tabular-nums">{hoursText(r.spanMinutes / 60)}</span> },
    ],
    [t],
  );

  const columns: DataTableColumn<PlanSummaryRow>[] = useMemo(
    () => [
      {
        id: 'driver',
        header: t('mplan.col.driver'),
        value: row => row.driverName,
        sortable: true,
        cell: row => (
          <div className="min-w-0">
            <span className="block truncate font-medium text-fg">{row.driverName}</span>
            {row.isOwner ? (
              <span className="text-[12px] text-fg-muted">{t('mp.pool.owner')}</span>
            ) : null}
          </div>
        ),
      },
      {
        id: 'assigned',
        header: t('mplan.col.assignedHours'),
        kind: 'number',
        value: row => row.assignedMinutes,
        sortable: true,
        cell: row => (
          <span className="block tabular-nums">
            {hoursText(row.assignedMinutes / 60)}
            {/* Below `sm` the deviation column is hidden rather than squeezed out
                of nine columns on a 375 px phone, so its figure moves here — the
                repo's rule for a narrow DataTable is to move a column into
                another cell, never to drop it. */}
            <span className="block text-[12px] font-normal text-fg-muted sm:hidden">
              {t('mplan.col.deviation')}: {deviationText(row.deviationHours)}
            </span>
          </span>
        ),
      },
      {
        id: 'min',
        header: t('mplan.col.minTarget'),
        kind: 'number',
        hideBelow: 'md',
        value: row => row.minHours,
        cell: row => <span className="tabular-nums">{hoursText(row.minHours)}</span>,
      },
      {
        id: 'max',
        header: t('mplan.col.maxTarget'),
        kind: 'number',
        hideBelow: 'md',
        value: row => row.effectiveMaxHours,
        // The cap has one source now, so there is nothing to mark: it is always
        // `max_salary / hourly_rate` (owner's decision, 01.10.2026 — the plan
        // works from salaries, not hours).
        cell: row => <span className="tabular-nums">{hoursText(row.effectiveMaxHours)}</span>,
      },
      {
        id: 'deviation',
        header: t('mplan.col.deviation'),
        kind: 'number',
        hideBelow: 'sm',
        value: row => row.deviationHours,
        sortable: true,
        cell: row => (
          <span
            className={cn(
              'tabular-nums',
              row.deviationHours != null && row.deviationHours < 0 && 'text-caution',
              row.deviationHours != null && row.deviationHours > 0 && 'text-critical',
            )}
          >
            {deviationText(row.deviationHours)}
          </span>
        ),
      },
      {
        id: 'salary',
        header: t('mplan.col.estimatedSalary'),
        kind: 'currency',
        hideBelow: 'lg',
        value: row => row.estimatedSalaryCents,
        cell: row => (
          <span className="tabular-nums">
            {/* No estimate rather than 0,00 €: an unusable hourly rate is a
                configuration error, and a zero would read as "costs nothing". */}
            {row.estimatedSalaryCents == null ? '—' : formatEuroCents(row.estimatedSalaryCents)}
          </span>
        ),
      },
      {
        id: 'blocks',
        header: t('mplan.col.blocks'),
        kind: 'number',
        hideBelow: 'sm',
        value: row => row.blockCount,
      },
      {
        id: 'trips',
        header: t('mplan.col.trips'),
        kind: 'number',
        hideBelow: 'lg',
        value: row => row.tripCount,
      },
      {
        id: 'status',
        header: t('mplan.col.status'),
        value: row => t(STATUS_KEYS[row.status]),
        cell: row => (
          <div className="flex flex-col items-start gap-1">
            <Badge tone={STATUS_TONES[row.status]} className="inline-flex items-center gap-1">
              {row.status === 'has_conflict' || row.status === 'above_cap' ? (
                <AlertTriangle aria-hidden className="size-3" />
              ) : null}
              {t(STATUS_KEYS[row.status])}
            </Badge>
            {row.status === 'no_range' ? (
              <span className="text-[12px] text-fg-muted">{t('mplan.status.noRangeHint')}</span>
            ) : null}
            {row.conflicts.length > 0 ? (
              <span className="text-[12px] text-fg-muted">
                {t('mplan.summary.conflictCount', { count: row.conflicts.length })}
              </span>
            ) : null}
          </div>
        ),
      },
    ],
    [t],
  );

  // Column 0 of the totals row is DataTable's own "Summe" label, so it carries
  // no figure of ours. Only the drivers who could be priced are summed; the
  // caveat under the table says so when that is not all of them.
  const totals = useMemo(() => {
    const assignedMinutes = summaryRows.reduce((sum, r) => sum + r.assignedMinutes, 0);
    return {
      assigned: hoursText(assignedMinutes / 60),
      blocks: formatNumber(summaryRows.reduce((sum, r) => sum + r.blockCount, 0)),
      trips: formatNumber(summaryRows.reduce((sum, r) => sum + r.tripCount, 0)),
      salary: formatEuroCents(pricedRows.reduce((sum, r) => sum + (r.estimatedSalaryCents ?? 0), 0)),
    };
  }, [summaryRows, pricedRows]);

  if (!companyId) {
    return (
      <div className="font-ui">
        <PageHeader title={t('mplan.title')} description={t('mplan.subtitle')} />
        <Alert tone="critical">{t('mplan.noCompany')}</Alert>
      </div>
    );
  }

  return (
    <div className="font-ui">
      <PageHeader
        title={t('mplan.title')}
        description={t('mplan.subtitle')}
        actions={
          plan && step >= 3 ? (
            <Badge tone="neutral">{t('mplan.summary.variant', { seed: plan.seed + 1 })}</Badge>
          ) : null
        }
      >
        <ol className="flex flex-wrap items-center gap-2" aria-label={t('mplan.stepsLabel')}>
          {STEP_KEYS.map((key, index) => {
            const number = index + 1;
            const current = number === step;
            return (
              <li key={key}>
                <span
                  aria-current={current ? 'step' : undefined}
                  className={cn(
                    'inline-flex items-center gap-2 rounded-full border px-3 py-1 text-[13px]',
                    current
                      ? 'border-brand bg-brand-soft font-semibold text-brand-text'
                      : number < step
                        ? 'border-line bg-sunken text-fg'
                        : 'border-line bg-raised text-fg-subtle',
                  )}
                >
                  <span className="tabular-nums">{number}</span>
                  {t(key)}
                </span>
              </li>
            );
          })}
        </ol>
      </PageHeader>

      {/* ── Screen 1: the month ──────────────────────────────────────────── */}
      {step === 1 ? (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <CalendarDays aria-hidden className="size-4 text-fg-muted" />
              {t('mplan.month.title')}
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            {importsFailed ? (
              <Alert tone="critical" title={t('mplan.month.loadFailedTitle')}>
                {t('mplan.month.loadFailed')}
              </Alert>
            ) : null}

            {importsLoading ? (
              <p className="text-sm text-fg-muted">{t('mplan.month.loading')}</p>
            ) : null}

            {plannable && plannable.months.length === 0 ? (
              <EmptyState
                icon={FileText}
                title={t('mplan.month.none')}
                description={t('mplan.month.noneHint')}
              />
            ) : null}

            {plannable && plannable.months.length > 0 ? (
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <Field label={t('mplan.month.label')} hint={t('mplan.month.hint')}>
                  <NativeSelect
                    value={monthKey}
                    onChange={event => {
                      setMonthKey(event.target.value);
                      // A different month is a different workload, so nothing
                      // built from the old one may survive the change.
                      setImportId('');
                      setTrips(null);
                      setPlan(null);
                    }}
                  >
                    {plannable.months.map(m => (
                      <option key={m.key} value={m.key}>
                        {t('mplan.month.option', {
                          month: monthLabel(m.year, m.month),
                          imports: m.imports.length,
                          trips: m.rowCount,
                        })}
                      </option>
                    ))}
                  </NativeSelect>
                </Field>

                {selectedMonth && selectedMonth.imports.length > 1 ? (
                  <Field label={t('mplan.import.label')} hint={t('mplan.import.hint')}>
                    <NativeSelect
                      value={importId}
                      onChange={event => {
                        setImportId(event.target.value);
                        setTrips(null);
                        setPlan(null);
                      }}
                    >
                      {selectedMonth.imports.map(i => (
                        <option key={i.id} value={i.id}>
                          {t('mplan.import.option', { file: i.fileName, trips: i.rowCount })}
                        </option>
                      ))}
                    </NativeSelect>
                  </Field>
                ) : selectedImport ? (
                  // Not a `Field`: it always renders a <label htmlFor>, and this
                  // month has one import, so there is no control for the label to
                  // point at. Same typography, no dangling `for`.
                  <div className="grid content-start gap-1.5">
                    <p className="text-[13px] font-medium text-fg-muted">{t('mplan.import.label')}</p>
                    <p className="text-sm text-fg">
                      {t('mplan.import.option', {
                        file: selectedImport.fileName,
                        trips: selectedImport.rowCount,
                      })}
                    </p>
                    <p className="text-xs text-fg-subtle">{t('mplan.import.hint')}</p>
                  </div>
                ) : null}
              </div>
            ) : null}

            {plannable && plannable.unreadable.length > 0 ? (
              <Alert tone="caution">
                {t('mplan.month.unreadable', { count: plannable.unreadable.length })}
              </Alert>
            ) : null}
            {plannable && plannable.archived.length > 0 ? (
              <Alert tone="neutral" role="note">
                {t('mplan.month.archived', { count: plannable.archived.length })}
              </Alert>
            ) : null}

            {tripsFailed ? (
              <Alert tone="critical" title={t('mplan.trips.loadFailedTitle')}>
                {t('mplan.trips.loadFailed')}
              </Alert>
            ) : null}

            <div className="flex flex-wrap items-center gap-2">
              <Button onClick={() => void loadTrips()} disabled={!importId || tripsLoading}>
                {tripsLoading ? t('mplan.trips.loading') : t('mplan.continue')}
              </Button>
            </div>
          </CardContent>
        </Card>
      ) : null}

      {/* ── Screen 2: the drivers, the switch duration, the confirm ──────────
          The pool stays mounted from here on, hidden when this is not the current
          step: it sets the suggested selection in an effect the first time its
          drivers load, so unmounting and remounting it would silently undo the
          operator's own selection on every return to this step. */}
      {step >= 2 && trips ? (
        <div className={cn('space-y-6', step !== 2 && 'hidden')}>
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <Users aria-hidden className="size-4 text-fg-muted" />
                {t('mplan.drivers.title')}
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              {selectedMonth ? (
                <p className="text-sm text-fg-muted">
                  {t('mplan.drivers.forMonth', {
                    month: monthLabel(selectedMonth.year, selectedMonth.month),
                    trips: trips.length,
                  })}
                </p>
              ) : null}

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <Field
                  label={t('mplan.switch.label')}
                  hint={t('mplan.switch.hint')}
                  error={switchMinutes == null ? t('mplan.switch.invalid') : undefined}
                >
                  <Input
                    type="number"
                    min={0}
                    step={5}
                    inputMode="numeric"
                    value={switchText}
                    onChange={event => setSwitchText(event.target.value)}
                  />
                </Field>

                <Field
                  label={t('mplan.minBlock.label')}
                  hint={t('mplan.minBlock.hint')}
                  error={minBlockMinutes == null ? t('mplan.minBlock.invalid') : undefined}
                >
                  <Input
                    type="number"
                    min={0}
                    step={15}
                    inputMode="numeric"
                    value={minBlockText}
                    onChange={event => setMinBlockText(event.target.value)}
                  />
                </Field>

                {/* A switch and not a number: it is on or off, and what it costs
                    is shown on the next step rather than guessed at here. */}
                <Field
                  label={t('mplan.split.label')}
                  hint={t('mplan.split.hint')}
                  className="sm:col-span-2"
                >
                  <label className="flex items-start gap-3 text-sm">
                    <input
                      type="checkbox"
                      className="mt-1 size-4 shrink-0 accent-[rgb(var(--brand))]"
                      checked={splitLongBlocks}
                      onChange={event => setSplitLongBlocks(event.target.checked)}
                    />
                    <span className="text-fg-muted">{t('mplan.split.explain')}</span>
                  </label>
                </Field>

                <Field
                  label={t('mplan.maxBlock.label')}
                  hint={t('mplan.maxBlock.hint')}
                  error={
                    maxBlockMinutes == null ? t('mplan.maxBlock.invalid')
                      : (maxBlockMinutes > 0 && minBlockMinutes != null
                         && minBlockMinutes > maxBlockMinutes)
                        ? t('mplan.maxBlock.belowMin')
                        : undefined
                  }
                >
                  <Input
                    type="number"
                    min={0}
                    step={30}
                    inputMode="numeric"
                    value={maxBlockText}
                    onChange={event => setMaxBlockText(event.target.value)}
                  />
                </Field>
              </div>
            </CardContent>
          </Card>

          <MonatsplanungDriverPool
            companyId={companyId}
            originalDriverNames={originalDriverNames}
            originalDriverIds={originalDriverIds}
            selectedIds={selectedDriverIds}
            onSelectedChange={setSelectedDriverIds}
            onDriversLoaded={setPoolDrivers}
          />

          {selectedDriverIds.size === 0 ? (
            <Alert tone="caution">{t('mplan.drivers.noneSelected')}</Alert>
          ) : null}
          {notesFailed ? (
            <Alert tone="critical" title={t('mplan.notes.loadFailedTitle')}>
              {t('mplan.notes.loadFailed')}
            </Alert>
          ) : null}
          {extrasFailed ? (
            <Alert tone="critical" title={t('mplan.extras.loadFailedTitle')}>
              {t('mplan.extras.loadFailed')}
            </Alert>
          ) : null}

          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              onClick={() => {
                setStep(1);
                setPlan(null);
              }}
            >
              {t('mplan.back')}
            </Button>
            <Button
              onClick={() => void generate(0)}
              disabled={
                generating || selectedDriverIds.size === 0
                || switchMinutes == null || minBlockMinutes == null || maxBlockMinutes == null
                // A minimum above the maximum asks for a block that cannot exist.
                || (maxBlockMinutes > 0 && minBlockMinutes > maxBlockMinutes)
              }
            >
              {generating ? t('mplan.generating') : t('mplan.drivers.confirm')}
            </Button>
          </div>
        </div>
      ) : null}

      {/* ── Step 3: the blocks, before anyone is assigned to them ─────────── */}
      {step === 3 && plan ? (
        <div className="space-y-4">
          <Card>
            <CardHeader>
              <CardTitle>{t('mplan.blocks.title')}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-2">
              <p className="text-sm text-fg-muted">{t('mplan.blocks.lede')}</p>
              <p className="text-sm">
                {t('mplan.blocks.summary', {
                  blocks: plan.blocks.length,
                  trips: plan.tripCount,
                  minutes: plan.switchMinutes,
                })}
              </p>
              <p className="text-sm text-fg-muted">
                {t('mplan.summary.tripCounts', {
                  canceled: plan.canceledCount,
                  rejected: plan.rejected.length,
                })}
              </p>
              {plan.minBlockMinutes > 0 || plan.maxBlockMinutes > 0 ? (
                <p className="text-sm text-fg-muted">
                  {plan.minBlockMinutes > 0
                    ? t('mplan.blocks.minimum', { minutes: plan.minBlockMinutes })
                    : ''}
                  {plan.minBlockMinutes > 0 && plan.maxBlockMinutes > 0 ? ' ' : ''}
                  {plan.maxBlockMinutes > 0
                    ? t('mplan.blocks.maximum', { minutes: plan.maxBlockMinutes })
                    : ''}
                </p>
              ) : null}
            </CardContent>
          </Card>

          {/* Blocks the merge pass could not bring up to the minimum, named rather
              than padded: a car that drove once for twelve minutes on a day it did
              nothing else has nothing on that day to be joined to. */}
          {plan.shortBlocks.length > 0 ? (
            <Alert tone="caution" title={t('mplan.blocks.stillShortTitle')}>
              {/* Two reasons, counted separately, because they call for different
                  things. "Alone on its day" is a fact about the month and nothing
                  can be done about it. "The ceiling forbids the merge" is the
                  operator's own maximum pulling against their own minimum, and
                  the lever is right there on step 2 — but the screen used to
                  print the first sentence for both, which on the owner's August
                  was wrong for 39 of 45 blocks and read as a broken pass. */}
              {(() => {
                const alone = plan.shortBlocks.filter(b => b.reason === 'alone_on_day').length;
                const ceiling = plan.shortBlocks.length - alone;
                return (
                  <>
                    {alone > 0 ? (
                      <p>{t('mplan.blocks.stillShort', {
                        count: alone, minutes: plan.minBlockMinutes,
                      })}</p>
                    ) : null}
                    {ceiling > 0 ? (
                      <>
                        <p className={alone > 0 ? 'mt-2' : undefined}>
                          {t('mplan.blocks.stillShortCeiling', {
                            count: ceiling,
                            minutes: plan.minBlockMinutes,
                            max: plan.maxBlockMinutes,
                          })}
                        </p>
                        {/* The sentence used to end in "raise it in step 2", which
                            is a report naming a lever somewhere else. It sets no
                            number -- how long a block may run is the operator's
                            judgement, not ours -- it only ends the hunt. */}
                        <Button
                          variant="secondary"
                          size="sm"
                          className="mt-2"
                          onClick={() => setStep(2)}
                        >
                          {t('mplan.blocks.adjustThreshold')}
                        </Button>
                      </>
                    ) : null}
                  </>
                );
              })()}
            </Alert>
          ) : null}

          {/* Blocks over the long-block threshold. With the switch off they are
              reported and never split, which is why the banner below says which
              of the two it is. A single ride is never cut either way. */}
          {/* What the split cost, ride by ride. The owner agreed to give these up;
              what he did not agree to is their disappearing without a name. A ride
              that leaves the plan unaccounted for is indistinguishable from a
              defect. */}
          {plan.handoverTrips.length > 0 ? (
            <Alert tone="caution" title={t('mplan.split.givenUpTitle')}>
              <p>{t('mplan.split.givenUp', { count: plan.handoverTrips.length })}</p>
              <ul className="mt-2 space-y-1 text-[13px]">
                {plan.handoverTrips.slice(0, 12).map(given => (
                  <li key={given.tripId} className="tabular-nums">
                    {given.vehicleId} · {dateTimeText(given.startMs)} – {timeText(given.endMs)}
                  </li>
                ))}
              </ul>
            </Alert>
          ) : null}

          {plan.longBlocks.length > 0 ? (
            <Alert tone="caution" title={t('mplan.blocks.stillLongTitle')}>
              {/* With the split switched OFF, "no gap is long enough" is simply
                  untrue — nothing was tried. Measured on the owner's August 2026:
                  11 blocks ran past the ceiling with the switch off and **1** with
                  it on, so the sentence was blaming the data for a setting. Say
                  which of the two it is. */}
              <p>
                {t(splitLongBlocks
                  ? 'mplan.blocks.stillLong'
                  : 'mplan.blocks.longNotSplitOff', {
                  count: plan.longBlocks.length,
                  minutes: plan.maxBlockMinutes,
                })}
              </p>
              {/* It turns the switch on and goes back to step 2; it does not
                  rebuild here. Two reasons, both load-bearing: `generate` closes
                  over `splitLongBlocks`, so calling it in the same handler would
                  rebuild with the old value; and the invalidating effect sets
                  `plan` to null on that change, which would empty this very step
                  mid-flight. So the operator confirms on step 2, where the ticked
                  box is visible -- the screen never shows a plan built with a
                  setting other than the one on display. */}
              {!splitLongBlocks ? (
                <Button
                  variant="secondary"
                  size="sm"
                  className="mt-2"
                  onClick={() => {
                    setSplitLongBlocks(true);
                    setStep(2);
                  }}
                >
                  {t('mplan.blocks.enableSplit')}
                </Button>
              ) : null}
            </Alert>
          ) : null}

          <DataTable
            rows={blockRows}
            columns={blockColumns}
            getRowId={row => row.id}
            caption={t('mplan.blocks.title')}
          />

          <div className="flex flex-wrap items-center gap-2">
            <Button variant="secondary" onClick={() => setStep(2)}>{t('mplan.back')}</Button>
            <Button onClick={shareToDrivers}>{t('mplan.blocks.share')}</Button>
          </div>
        </div>
      ) : null}

      {/* ── Steps 4-6: one summary, three different things to do with it ─────
          The distribution, what regenerating changed, and the confirmation are
          the same table read three ways. Rendering it three times would be three
          places for one figure to drift. */}
      {step >= 4 && step <= 6 && plan?.result && plan.validation ? (
        <div className="space-y-6">
          <Card>
            <CardHeader>
              <CardTitle>{t('mplan.summary.title')}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-1">
              <p className="text-sm text-fg-muted">
                {t('mplan.summary.source', {
                  trips: plan.tripCount,
                  blocks: plan.blocks.length,
                  minutes: plan.switchMinutes,
                })}
              </p>
              <p className="text-sm text-fg-muted">
                {t('mplan.summary.tripCounts', {
                  canceled: plan.canceledCount,
                  rejected: plan.rejected.length,
                })}
              </p>
            </CardContent>
          </Card>

          {plan.validation.violations.length > 0 ? (
            <Alert tone="critical" title={t('mplan.violations.title')}>
              <ul className="list-disc space-y-1 ps-5">
                {plan.validation.violations.slice(0, VIOLATIONS_SHOWN).map((v, index) => (
                  <li key={`${v.rule}-${v.blockId ?? ''}-${v.driverId ?? ''}-${index}`}>
                    <span className="font-medium">{t(VIOLATION_KEYS[v.rule])}</span>
                    <span className="text-[13px]"> — {describePlanViolation(v, findingContext)}</span>
                  </li>
                ))}
              </ul>
              {plan.validation.violations.length > VIOLATIONS_SHOWN ? (
                <p className="mt-1">
                  {t('mplan.violations.more', {
                    count: plan.validation.violations.length - VIOLATIONS_SHOWN,
                  })}
                </p>
              ) : null}
            </Alert>
          ) : null}

          <DataTable
            columns={columns}
            rows={summaryRows}
            getRowId={row => row.driverId}
            caption={t('mplan.summary.caption')}
            initialSort={{ columnId: 'driver', direction: 'asc' }}
            totals={totals}
            emptyState={<EmptyState icon={Users} title={t('mplan.summary.noDrivers')} />}
          />

          {summaryRows.length > 0 && pricedRows.length < summaryRows.length ? (
            <Alert tone="caution">
              {t('mplan.summary.partialSalary', {
                priced: pricedRows.length,
                total: summaryRows.length,
              })}
            </Alert>
          ) : null}

          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <Info aria-hidden className="size-4 text-fg-muted" />
                {t('mplan.warnings.title')}
              </CardTitle>
            </CardHeader>
            <CardContent>
              {warningGroups.length === 0 ? (
                <p className="flex items-center gap-2 text-sm text-positive">
                  <CheckCircle2 aria-hidden className="size-4" />
                  {t('mplan.warnings.none')}
                </p>
              ) : (
                <ul className="space-y-3">
                  {warningGroups.map(group => (
                    <li key={group.kind}>
                      <p className="text-sm font-medium text-fg">
                        {t('mplan.warn.withCount', {
                          label: t(WARNING_KEYS[group.kind as PlanWarning['kind']]),
                          count: group.count,
                        })}
                      </p>
                      <ul className="mt-1 list-disc space-y-0.5 ps-5 text-[13px] text-fg-muted">
                        {group.items.map((warning, index) => (
                          <li key={`${group.kind}-${index}`}>{describePlanWarning(warning, findingContext)}</li>
                        ))}
                      </ul>
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>

          {!plan.validation.confirmable ? (
            <Alert tone="critical">
              {t('mplan.summary.blocked', { count: plan.validation.violations.length })}
            </Alert>
          ) : null}
          {plan.validation.confirmable && !mayConfirm ? (
            <Alert tone="caution">{t('mplan.summary.noWriteRight')}</Alert>
          ) : null}

          <div className="flex flex-wrap items-center gap-2">
            {/* Back to the blocks, not to the drivers: step 3 is what this
                distribution was made from, and it is one press away. */}
            <Button variant="secondary" onClick={() => setStep(3)}>
              {t('mplan.back')}
            </Button>
            <Button variant="secondary" onClick={regenerate}>
              <RotateCw aria-hidden className="size-4" />
              {step === 5 ? t('mplan.regen.again') : t('mplan.summary.regenerate')}
            </Button>
            {/* Criterion 15's gate. It reads `validatePlan`'s answer, which is
                the second, independent check: it re-derives every hard rule from
                the blocks and the notes and trusts nothing the assigner wrote.
                Running it again on click would return the same value by
                construction — the inputs are immutable and in memory — so the
                button reads the answer rather than recomputing it. What still
                has to happen at the save step is the *other* re-check: that the
                month's data has not moved in the database since this plan was
                built, and that only one plan stays active for the month (§9). */}
            {step === 6 ? (
              <Button onClick={() => void saveAndConfirm(false)} disabled={!confirmable || saving}>
                {saving ? t('mplan.summary.saving') : t('mplan.summary.confirm')}
              </Button>
            ) : (
              <Button onClick={() => setStep(6)} disabled={!confirmable}>
                {t('mplan.summary.confirm')}
              </Button>
            )}
          </div>

          {/* Step 5's answer, and the reason this step exists at all. The owner
              reported the button as broken; it was working silently, which is
              worse. Now it says what it did — including that it did nothing, and
              why that is correct. */}
          {step === 5 && regenerationDiff ? (
            <Alert
              tone={
                searchReport?.cost ? 'caution'
                  : regenerationDiff.changed.length > 0 ? 'positive' : 'neutral'
              }
              title={t('mplan.regen.title')}
              className="mt-3"
            >
              {regenerationDiff.changed.length === 0 ? (
                <>
                  <p className="font-medium">{t('mplan.regen.nothingChanged')}</p>
                  <p className="mt-1 text-[13px]">
                    {searchReport
                      ? t('mplan.regen.searchedNothing', { tried: searchReport.tried })
                      : t('mplan.regen.nothingChangedWhy')}
                  </p>
                </>
              ) : (
                <>
                  <p>
                    {t('mplan.regen.changed', {
                      count: regenerationDiff.changed.length,
                      total: regenerationDiff.changed.length + regenerationDiff.unchanged,
                    })}
                  </p>
                  {searchReport ? (
                    <p className="mt-1 text-[13px]">
                      {t('mplan.regen.searched', {
                        tried: searchReport.tried,
                        equal: searchReport.equallyGood,
                      })}
                    </p>
                  ) : null}
                  {/* What this alternative costs, when the search found none that
                      was at least as good. Never silent: the operator asked to see
                      another distribution and is shown one, so they have to be
                      told in which figure it is worse, and by how much. */}
                  {searchReport?.cost ? (
                    <p className="mt-2 text-[13px] font-medium">
                      {t('mplan.regen.cost', {
                        field: t(QUALITY_FIELD_KEYS[searchReport.cost.field]),
                        by: formatQualityDelta(searchReport.cost),
                      })}
                    </p>
                  ) : null}
                  <ul className="mt-2 space-y-1 text-[13px]">
                    {regenerationDiff.changed.slice(0, 12).map(c => (
                      <li key={c.blockId} className="ltr:text-start">
                        {/* The block by its vehicle and when it starts, never by
                            its id: that id is `vehicleId|startMs`, so the line
                            read "351ca614-…-fb70-d9fbf899bac5|1791664200000",
                            which names nothing an operator can look up. Found by
                            walking the eight steps on staging, not by reading. */}
                        <span className="tabular-nums">{blockLabel(c.blockId)}</span>
                        {': '}
                        <bdi>{driverNameOf(c.from) ?? t('mplan.regen.unassigned')}</bdi>
                        {` ${transitionArrow(language)} `}
                        <span className="font-medium [unicode-bidi:isolate]">
                          {driverNameOf(c.to) ?? t('mplan.regen.unassigned')}
                        </span>
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </Alert>
          ) : null}

          {/* The owner's free time, which is what an operator looking at
              unassigned blocks actually wants to know (his request of
              03.10.2026). Measured on his own August the day it was built: the
              owner held 156 h and was free for 596 h in 70 windows, the longest a
              whole day, against 56 unassigned blocks totalling 184 h — all 56 of
              which would fit in some window.

              It is a VIEW and assigns nothing. The blocks do not fit at their own
              times, and moving one into a window would make the Fahrtenbuch state
              that a journey happened at a time it did not — this module's recorded
              boundary. So the screen shows the room and leaves the decision to a
              person. */}
          {ownerFree && ownerFree.windows.length > 0 ? (
            <Alert tone="neutral" title={t('mplan.ownerFree.title')} className="mt-3">
              <p>
                {t('mplan.ownerFree.summary', {
                  hours: formatHours(ownerFree.totalMinutes / 60),
                  windows: ownerFree.windows.length,
                  assigned: formatHours(ownerFree.assignedMinutes / 60),
                  days: ownerFree.daysCounted,
                })}
              </p>
              <ul className="mt-2 space-y-1 text-[13px]">
                {ownerFree.windows.slice(0, 14).map(w => (
                  <li key={`${w.day}-${w.startMs}`} className="tabular-nums">
                    {/* The end carries its own date whenever it is not the start's.
                        Without it a whole day printed "02.11.2026 00:00 – 00:00",
                        which reads as a window of zero length — found by walking
                        it in a browser, not by reading the line. */}
                    {dateTimeText(w.startMs)} – {windowEndText(w.startMs, w.endMs)}
                    {'  ·  '}
                    {formatHours(w.minutes / 60)} h
                  </li>
                ))}
              </ul>
              {ownerFree.windows.length > 14 ? (
                <p className="mt-1 text-[13px] text-fg-muted">
                  {t('mplan.ownerFree.more', { count: ownerFree.windows.length - 14 })}
                </p>
              ) : null}
            </Alert>
          ) : null}

          {/* §9's choice, and the only refusal that has one. The draft is
              already written, so replacing acts on it rather than saving a
              second draft the save would then discard — which would read as a
              button that does nothing. */}
          {pendingReplace ? (
            <Alert tone="caution" title={t('mplan.save.planExistsTitle')} className="mt-3">
              <p>{t('mplan.save.planExistsBody')}</p>
              <div className="mt-2 flex flex-wrap gap-2">
                <Button size="sm" onClick={() => void saveAndConfirm(true)} disabled={saving}>
                  {t('mplan.save.replace')}
                </Button>
                <Button size="sm" variant="secondary" onClick={() => setPendingReplace(null)}
                        disabled={saving}>
                  {t('mplan.save.keep')}
                </Button>
              </div>
            </Alert>
          ) : null}

          {/* Every other refusal is named, never summarised as "failed": the
              reason codes are the database's own and each one tells the operator
              something different about what to do next. */}
          {saveState && !saveState.ok && saveState.reason !== 'plan_exists' ? (
            <Alert tone="critical" title={t('mplan.save.failedTitle')} className="mt-3">
              <p>{t(SAVE_REASON_KEYS[saveState.reason] ?? 'mplan.save.reason.network')}</p>
              {saveState.detail ? (
                <p className="mt-1 text-[13px] opacity-80">{saveState.detail}</p>
              ) : null}
            </Alert>
          ) : null}
          <p className="mt-2 text-[13px] text-fg-muted">{t('mplan.summary.regenerateHint')}</p>
        </div>
      ) : null}

      {/* ── Step 7: the same blocks, read by driver instead of by vehicle ──── */}
      {step === 7 && plan?.result ? (
        <div className="space-y-4">
          <Card>
            <CardHeader>
              <CardTitle>{t('mplan.shifts.title')}</CardTitle>
            </CardHeader>
            <CardContent>
              <p className="text-sm text-fg-muted">{t('mplan.shifts.lede')}</p>
            </CardContent>
          </Card>

          {driverShifts.map(d => (
            <Card key={d.driverId}>
              <CardHeader>
                <CardTitle className="text-base">
                  {d.driverName}
                  <span className="ms-2 text-[13px] font-normal text-fg-muted">
                    {d.shifts.length > 0
                      ? `${d.shifts.length} · ${hoursText(d.totalHours)} ${t('mplan.unitHours')}`
                      : ''}
                  </span>
                </CardTitle>
              </CardHeader>
              <CardContent>
                {d.shifts.length === 0 ? (
                  <p className="text-sm text-fg-muted">{t('mplan.shifts.noShifts')}</p>
                ) : (
                  <DataTable
                    rows={d.shifts}
                    columns={shiftColumns}
                    getRowId={row => row.id}
                    caption={d.driverName}
                  />
                )}
              </CardContent>
            </Card>
          ))}

          <div className="flex flex-wrap items-center gap-2">
            <Button variant="secondary" onClick={() => setStep(6)}>{t('mplan.back')}</Button>
            <Button onClick={() => setStep(8)}>{t('mplan.toDocuments')}</Button>
          </div>
        </div>
      ) : null}

      {/* ── Step 8: the documents ──────────────────────── */}
      {/* Everything here is drawn by the three document builders from
          `storedPlan`, which is the stored plan column for column. The step
          component holds no planning rule and formats no figure — its own header
          says why that is the point, and `monthlyPlanDocuments.ts` is the
          contract it renders. */}
      {step === 8 && storedPlan ? (
        <MonthlyPlanDocumentsStep
          plan={storedPlan}
          companyName={companyName}
          personalnummerByDriverId={personalnummerByDriverId}
          confirmable={plan?.validation?.confirmable === true}
          loadFailed={anyReadFailed}
          onBack={() => setStep(7)}
        />
      ) : null}
    </div>
  );
}
