import { useMemo, useRef, useState } from 'react';
import { AlertTriangle, Download, Loader2 } from 'lucide-react';
import { supabase } from '../lib/supabase';
import { useToast } from '../contexts/ToastContext';
import { useTranslation } from '../contexts/LanguageContext';
import { wordLocale, type Language, type TranslationKey } from '../i18n';
import { addDaysIso, type UnmatchedEarner } from '../../supabase/functions/_shared/uber-earnings-core';
import {
  blockingEarners,
  buildImportRows,
  canConfirmImport,
  earnerDriverDays,
  findExistingIncome,
  findUnlinked,
  skippedFigures,
  skippedFigureLabel,
  groupByBusinessMonth,
  importRpcArgs,
  readImportAnswer,
  readPullAnswer,
  splitEarners,
  uberWindowLabel,
  weekNumberOf,
  UBER_SOURCE,
  type BlockingEarner,
  type DriverLinks,
  type ExistingIncome,
  type DriverPreview,
  type StoredUberRow,
  type WeekEarnings,
} from '../utils/uberEarningsImport';
import { dayPieces, mergePieces, type PulledPiece } from '../utils/uberDayPull';
import {
  MAX_SELECTABLE_DAYS,
  dayRangeExceedsCap,
  dayRangeToDates,
  defaultDayRange,
  groupDaysByMonthAndWeek,
  isDaySelected,
  rangeDayCount,
  recentUberDays,
  toggleDay,
  uberDayWindowLabel,
  type DayRange,
  normalizePartnerReason,
} from '../utils/uberPeriods';
import {
  Alert,
  Badge,
  Button,
  DataTable,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  formatDate,
  formatEuroCents,
  cn,
  formatNumber,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  type DataTableColumn,
} from './ui';

interface Props {
  isOpen: boolean;
  onClose: () => void;
  /** Called after the rows are written, so the screen reloads its list. */
  onImported: () => void;
}

type PreviewView = 'weekly' | 'monthly';

type Stage = 'range' | 'pulling' | 'preview' | 'importing';

interface Pulled {
  weeks: WeekEarnings[];
  links: DriverLinks;
  unmatched: UnmatchedEarner[];
  /** Income already in the table around the range, whatever its source. */
  existing: ExistingIncome[];
  /** False when the lookup failed or hit the row cap: "none found" would be a claim. */
  existingComplete: boolean;
  /**
   * Every Uber row around the range, whoever it is stored for. Read only when
   * an earner is to be booked without a driver, for the check that refuses an
   * earner's day still holding a driver's rows (`earnerDriverDays`).
   */
  storedUber: StoredUberRow[];
  storedUberComplete: boolean;
}

// PostgREST answers at most this many rows; reaching it means the list may be cut.
const EXISTING_ROW_CAP = 1000;

/**
 * One round trip for the whole range: every income row of the linked drivers
 * from six days before the range (an earlier import can overlap it by its
 * period) to its end. Matching per driver and week happens in the browser.
 */
async function loadExistingIncome(
  from: string, to: string, links: DriverLinks, earnerNames: readonly string[],
): Promise<{ rows: ExistingIncome[]; complete: boolean }> {
  const names = [...new Set([...Object.values(links).map(l => l.driverName), ...earnerNames])];
  if (names.length === 0) return { rows: [], complete: true };
  const { data, error } = await supabase
    .from('income')
    .select('driver_name, date, type, amount, source, source_driver_key, source_period_start, source_period_end')
    .gte('date', addDaysIso(from, -6))
    .lte('date', to)
    .in('driver_name', names)
    .limit(EXISTING_ROW_CAP);
  if (error || !data) return { rows: [], complete: false };
  return { rows: data as ExistingIncome[], complete: data.length < EXISTING_ROW_CAP };
}

/**
 * Every Uber row from six days before the range to its end, whatever name it
 * carries: a driver's day rows may sit under a name the pull does not show. Only
 * asked when an earner is to be booked; otherwise nothing reads it.
 */
async function loadStoredUber(
  from: string, to: string, needed: boolean,
): Promise<{ rows: StoredUberRow[]; complete: boolean }> {
  if (!needed) return { rows: [], complete: true };
  const { data, error } = await supabase
    .from('income')
    .select('date, source_driver_key, source_period_start, source_period_end')
    .eq('source', UBER_SOURCE)
    .gte('date', addDaysIso(from, -6))
    .lte('date', to)
    .limit(EXISTING_ROW_CAP);
  if (error || !data) return { rows: [], complete: false };
  return { rows: data as StoredUberRow[], complete: data.length < EXISTING_ROW_CAP };
}

// Reidey's own stable refusal reasons, named. Anything else is shown with its
// code rather than as a bare failure: a pull that touches money says what it is.
const PARTNER_REASON_KEYS: Record<string, TranslationKey> = {
  no_proxy: 'inc.uber.err.partner.no_proxy',
  uber_session_rejected: 'inc.uber.err.partner.uber_session_rejected',
  too_many_pages: 'inc.uber.err.partner.too_many_pages',
  unreadable_amount: 'inc.uber.err.partner.unreadable_amount',
  range_too_long: 'inc.uber.err.partner.range_too_long',
};

// Reasons the edge function and the database answer with. Values are
// TranslationKeys; an unknown reason falls through to the generic sentence.
const PULL_REASON_KEYS: Record<string, TranslationKey> = {
  not_authorized: 'inc.uber.err.notAuthorized',
  not_connected: 'inc.uber.err.notConnected',
  seal_unreadable: 'inc.uber.err.notConnected',
  token_rejected: 'inc.uber.err.tokenRejected',
  partner_unavailable: 'inc.uber.err.partnerUnavailable',
  partner_malformed: 'inc.uber.err.partnerMalformed',
  invalid_range: 'inc.uber.err.invalidRange',
  range_too_long: 'inc.uber.err.rangeTooLong',
};

const IMPORT_HINT_KEYS: Record<string, TranslationKey> = {
  not_authorized: 'inc.uber.err.notAuthorized',
  platform_session_not_allowed: 'inc.uber.err.platformSession',
  driver_not_linked: 'inc.uber.err.driverNotLinked',
  unmatched_day_has_driver_rows: 'inc.uber.err.unmatchedDayHasDriverRows',
  already_imported: 'inc.uber.err.alreadyImported',
  invalid_request: 'inc.uber.err.invalidRows',
  invalid_period: 'inc.uber.err.invalidRows',
};

/** supabase-js hides the body of a non-2xx answer behind `error.context`. */
async function failureReason(error: unknown): Promise<string | null> {
  const context = (error as { context?: unknown } | null)?.context;
  if (!(context instanceof Response)) return null;
  try {
    const body = (await context.clone().json()) as { reason?: unknown };
    return typeof body?.reason === 'string' ? body.reason : null;
  } catch {
    return null;
  }
}

/** The fixed code beside a refusal's reason (`amount_invalid`, ...), or ''. */
async function failureProblem(error: unknown): Promise<string> {
  const context = (error as { context?: unknown } | null)?.context;
  if (!(context instanceof Response)) return '';
  try {
    const body = (await context.clone().json()) as { problem?: unknown };
    return typeof body?.problem === 'string' ? body.problem : '';
  } catch {
    return '';
  }
}

const MONTH_KEYS: readonly TranslationKey[] = [
  'doc.month.january', 'doc.month.february', 'doc.month.march', 'doc.month.april',
  'doc.month.may', 'doc.month.june', 'doc.month.july', 'doc.month.august',
  'doc.month.september', 'doc.month.october', 'doc.month.november', 'doc.month.december',
];

/** Why the chosen days cannot be pulled yet, or null. Said before any request is sent. */
function periodProblemKey(dayRange: DayRange | null): TranslationKey | null {
  if (!dayRange) return 'inc.uber.period.noDay';
  return dayRangeExceedsCap(dayRange) ? 'inc.uber.period.tooManyDays' : null;
}

/** 'Di.' / 'Tue': display only, from the ISO date itself so no time zone moves it. */
function weekdayShort(iso: string, language: Language): string {
  const [y, m, d] = iso.split('-').map(Number);
  return new Intl.DateTimeFormat(wordLocale(language), { weekday: 'short', timeZone: 'UTC' })
    .format(new Date(Date.UTC(y!, m! - 1, d!)));
}

function UberEarningsImportModal({ isOpen, onClose, onImported }: Props) {
  const { t, tPlural, language } = useTranslation();
  const { success } = useToast();
  const now = useMemo(() => new Date(), []);
  const dayGroups = useMemo(() => groupDaysByMonthAndWeek(recentUberDays(now)), [now]);
  // Days only (owner, 30.11.2026): the screens sum days into weeks and months.
  const [dayRange, setDayRange] = useState<DayRange | null>(() => defaultDayRange(now));
  const [stage, setStage] = useState<Stage>('range');
  const [pulled, setPulled] = useState<Pulled | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [view, setView] = useState<PreviewView>('weekly');
  // The operator's choice to replace an earlier Uber import. Never carried over: a new pull asks again.
  const [replaceChosen, setReplaceChosen] = useState(false);
  // A pull still in flight when the dialog closes must not open a preview later.
  const generation = useRef(0);

  const { from, to } = dayRange ? dayRangeToDates(dayRange) : { from: '', to: '' };
  const dayCount = rangeDayCount(dayRange);
  const canPull = dayRange !== null && !dayRangeExceedsCap(dayRange);
  const periodProblem = periodProblemKey(dayRange);

  const rows = useMemo(() => (pulled ? buildImportRows(pulled.weeks) : []), [pulled]);
  const unlinked = useMemo(() => (pulled ? findUnlinked(pulled.weeks, pulled.links) : []), [pulled]);
  const skipped = useMemo(() => (pulled ? skippedFigures(pulled.weeks) : []), [pulled]);
  // An earlier import is judged per key, and an earner booked without a driver
  // is looked up by its own key and name.
  const existingByWeek = useMemo(
    () => (pulled ? findExistingIncome(pulled.weeks, pulled.links, pulled.existing) : []),
    [pulled],
  );
  const manualWeeks = existingByWeek.filter(e => e.manualCount > 0);
  const importedWeeks = existingByWeek.filter(e => e.importedCount > 0);
  // Every earner the import cannot write stops it and is named: an earner
  // Reidey cannot place and sends no figures for (or contradicts itself on), an
  // earner whose day already holds a driver's rows the pull does not cover, and
  // a Reidey driver nobody here has linked. An earner Reidey sends figures, a
  // name and an Uber uuid for is booked without a driver instead (02.12.2026).
  const split = useMemo(() => (pulled ? splitEarners(pulled.weeks, pulled.unmatched) : null), [pulled]);
  const driverDays = useMemo(
    () => (pulled ? earnerDriverDays(rows, pulled.storedUber) : []),
    [pulled, rows],
  );
  const blocking = useMemo(
    () => blockingEarners(unlinked, split?.unbooked ?? [], driverDays),
    [unlinked, split, driverDays],
  );
  // The weekly view is read OUT of the monthly grouping, so the two can only
  // ever show the same per-week figures.
  const months = useMemo(() => (pulled ? groupByBusinessMonth(pulled.weeks, pulled.links) : []), [pulled]);
  const weekly = useMemo(() => months.flatMap(m => m.weeks), [months]);

  const close = () => {
    generation.current += 1;
    setStage('range');
    setPulled(null);
    setProblem(null);
    setReplaceChosen(false);
    onClose();
  };

  /** One request of at most three days; a refusal comes back as the sentence to show. */
  const pullPiece = async (piece: { from: string; to: string }): Promise<PulledPiece | string> => {
    // `granularity: 'day'` makes one row per day, the shape the daily job writes.
    const { data, error } = await supabase.functions.invoke('uber-earnings-pull', {
      body: { from: piece.from, to: piece.to, granularity: 'day' },
    });
    const body = data as
      { reason?: string; partner_reason?: string; partner_detail?: string; problem?: string } | null;
    const reason = error ? await failureReason(error) : body?.reason ?? null;
    const problemCode = error ? await failureProblem(error) : body?.problem ?? '';
    const read = error || reason ? null : readPullAnswer(data);
    if (read) return read;
    const partnerReason = reason === 'partner_refused' ? normalizePartnerReason(body?.partner_reason ?? '') : '';
    // A reason we have no sentence for is shown with Reidey's own — `uber_error`
    // is its catch-all for "Uber answered with something other than 2xx, 401
    // or 403", so a 400 and a 429 arrive under one word and need different
    // fixes. The status is in that sentence, and showing the code alone left
    // nothing to act on.
    const named = partnerReason !== '' && PARTNER_REASON_KEYS[partnerReason] !== undefined;
    const detail = !named ? (body?.partner_detail ?? '').trim() : '';
    if (reason === 'partner_refused') {
      if (named) return t(PARTNER_REASON_KEYS[partnerReason]!);
      return detail !== ''
        ? t('inc.uber.err.partner.detail', { reason: partnerReason, detail })
        : t('inc.uber.err.partner.generic', { reason: partnerReason });
    }
    return `${t(reason && PULL_REASON_KEYS[reason] ? PULL_REASON_KEYS[reason] : 'inc.uber.err.generic')}${
      /^[a-z][a-z0-9_]{0,59}$/.test(problemCode) ? ` (${problemCode})` : ''}`;
  };

  const pull = async () => {
    const mine = ++generation.current;
    setStage('pulling');
    setProblem(null);
    setView('weekly');
    setReplaceChosen(false);
    try {
      const parts: PulledPiece[] = [];
      // Sequential: one failed piece shows its own reason and nothing half-merged is previewed.
      for (const piece of dayPieces(from, to)) {
        const part = await pullPiece(piece);
        if (mine !== generation.current) return;
        if (typeof part === 'string') {
          setProblem(part);
          setStage('range');
          return;
        }
        parts.push(part);
      }
      const read = mergePieces(parts);
      const { booked } = splitEarners(read.weeks, read.unmatched);
      const earnerNames = [...new Set(booked.map(b => b.earner.name))];
      const [existing, stored] = await Promise.all([
        loadExistingIncome(from, to, read.links, earnerNames),
        loadStoredUber(from, to, booked.length > 0),
      ]);
      if (mine !== generation.current) return;
      setPulled({
        ...read, existing: existing.rows, existingComplete: existing.complete,
        storedUber: stored.rows, storedUberComplete: stored.complete,
      });
      setStage('preview');
    } catch {
      if (mine !== generation.current) return;
      setProblem(t('inc.uber.err.generic'));
      setStage('range');
    }
  };

  const confirm = async () => {
    setStage('importing');
    setProblem(null);
    const { data, error } = await supabase.rpc('income_import_uber', importRpcArgs(rows, importedWeeks.length, replaceChosen));
    if (error) {
      const hint = (error as { hint?: string }).hint ?? '';
      // A day inside an already imported period is the likeliest refusal of a daily import.
      const key = hint === 'already_imported'
        ? 'inc.uber.err.alreadyImportedDaily'
        : IMPORT_HINT_KEYS[hint] ?? 'inc.uber.err.generic';
      const detail = hint === 'driver_not_linked' ? (error as { details?: string }).details : undefined;
      setProblem(detail ? `${t(key)} (${detail})` : t(key));
      setStage('preview');
      return;
    }
    const result = readImportAnswer(data, rows.length);
    const replaced = result.deleted > 0
      ? ` ${tPlural({ one: 'inc.uber.replace.done.one', other: 'inc.uber.replace.done.other' }, result.deleted)}`
      : '';
    success(
      t('inc.uber.doneTitle'),
      t('inc.uber.doneBody', { rows: String(result.inserted), drivers: String(result.drivers) }) + replaced,
    );
    onImported();
    close();
  };

  // ── Presentation ──────────────────────────────────────────────────────────

  const money = (cents: number) => <span className="tabular-nums">{formatEuroCents(cents)}</span>;

  const columns: DataTableColumn<DriverPreview>[] = [
    {
      id: 'driver',
      header: t('common.driver'),
      value: row => row.ourName ?? row.uberName,
      cell: row => (
        <div className="grid gap-0.5">
          {row.ourName ? (
            <span className="font-medium text-fg">{row.ourName}</span>
          ) : row.withoutDriver ? (
            <span className="inline-flex flex-wrap items-center gap-2">
              <span className="font-medium text-fg">{row.uberName}</span>
              <Badge tone="neutral">{t('inc.uber.withoutDriver')}</Badge>
            </span>
          ) : (
            <span className="inline-flex flex-wrap items-center gap-2">
              <span className="font-medium text-fg">{row.uberName}</span>
              <Badge tone="critical">{t('inc.uber.unlinked')}</Badge>
            </span>
          )}
          {row.ourName && row.ourName !== row.uberName && (
            <span className="text-xs text-fg-subtle">{t('inc.uber.uberName', { name: row.uberName })}</span>
          )}
        </div>
      ),
    },
    { id: 'fare', header: t('inc.nettoFahrpreis'), kind: 'currency', value: row => row.fareCents, cell: row => money(row.fareCents) },
    { id: 'promotion', header: t('inc.typeAktionen'), kind: 'currency', value: row => row.promotionCents, cell: row => money(row.promotionCents), hideBelow: 'md' },
    { id: 'tips', header: t('inc.typeTrinkgeld'), kind: 'currency', value: row => row.tipsCents, cell: row => money(row.tipsCents), hideBelow: 'md' },
    { id: 'cash', header: t('inc.typeBargeld'), kind: 'currency', value: row => row.cashCents, cell: row => money(row.cashCents), hideBelow: 'sm' },
    {
      id: 'trips',
      header: t('inc.tripCount'),
      kind: 'number',
      value: row => row.trips,
      cell: row => (row.trips === null ? '—' : formatNumber(row.trips)),
      hideBelow: 'sm',
    },
    {
      id: 'difference',
      header: t('inc.uber.difference'),
      kind: 'currency',
      value: row => row.differenceCents,
      cell: row =>
        row.hasDifference ? (
          <span className="inline-flex items-center justify-end gap-1 font-medium tabular-nums text-critical">
            <AlertTriangle aria-hidden className="size-3.5" />
            {formatEuroCents(row.differenceCents)}
            <span className="sr-only"> {t('inc.uber.differenceFlag')}</span>
          </span>
        ) : (
          money(0)
        ),
    },
  ];

  const existingVars = (e: { driverName: string; segment: WeekEarnings['segment'] }, count: number) => ({
    name: e.driverName,
    week: t('inc.weekLabel', { week: weekNumberOf(e.segment) }),
    from: formatDate(e.segment.from),
    to: formatDate(e.segment.to),
    count: String(count),
  });
  const blockedLine = (b: BlockingEarner) => {
    switch (b.kind) {
      case 'unmatched_at_reidey': return t('inc.uber.blockedUnmatched', { name: b.name });
      case 'unmatched_contradictory': return t('inc.uber.blockedContradictory', { name: b.name });
      case 'unmatched_split': return t('inc.uber.blockedSplit', { name: b.name });
      case 'unmatched_driver_day':
        return t('inc.uber.blockedDriverDay', { name: b.name, day: formatDate(b.day ?? '') });
      default: return t('inc.uber.blockedUnlinked', { name: b.name, id: b.externalDriverId ?? '' });
    }
  };
  const weekHeading = (segment: WeekEarnings['segment'], week: number) =>
    `${t('inc.weekLabel', { week })} ${uberWindowLabel(segment)}`;
  const monthName = (month: number) => t(MONTH_KEYS[month - 1]!);

  const busy = stage === 'pulling' || stage === 'importing';
  const rowClass = (selected: boolean) => cn(
    'flex min-h-10 cursor-pointer flex-wrap items-center gap-x-3 gap-y-1 rounded-control border px-3 py-2 text-sm [@media(pointer:coarse)]:min-h-11',
    selected ? 'border-brand bg-brand-soft' : 'border-border bg-raised',
  );
  const inputClass = 'size-4 shrink-0 accent-brand [@media(pointer:coarse)]:size-5';

  const dayPicker = (
    <div className="grid grid-cols-1 gap-4">
      <p className="text-xs text-fg-subtle">{t('inc.uber.period.dayHint')}</p>
      <p className="text-xs text-fg-subtle">{t('inc.uber.period.dayWrites')}</p>
      <div role="group" aria-label={t('inc.uber.period.dayListLabel')} className="grid max-h-80 grid-cols-1 gap-4 overflow-y-auto pe-1">
        {dayGroups.map(month => (
          <section key={`${month.year}-${month.month}`} className="grid grid-cols-1 gap-3">
            <h3 className="text-sm font-semibold text-fg">{`${monthName(month.month)} ${month.year}`}</h3>
            {month.weeks.map(week => (
              <div key={week.monday} className="grid grid-cols-1 gap-2">
                <h4 className="text-xs font-medium text-fg-muted">{t('inc.weekLabel', { week: week.weekNumber })}</h4>
                {week.days.map(day => {
                  const selected = isDaySelected(dayRange, day.date);
                  return (
                    <label key={day.date} className={rowClass(selected)}>
                      <input
                        type="checkbox"
                        className={inputClass}
                        checked={selected}
                        disabled={busy}
                        onChange={() => setDayRange(toggleDay(dayRange, day.date))}
                      />
                      <span className="font-medium text-fg tabular-nums">
                        {`${weekdayShort(day.date, language)} ${formatDate(day.date)}`}
                      </span>
                      <span className="min-w-0 text-fg-muted tabular-nums">{uberDayWindowLabel(day)}</span>
                      {day.running && <Badge tone="brand">{t('inc.uber.period.running')}</Badge>}
                    </label>
                  );
                })}
              </div>
            ))}
          </section>
        ))}
      </div>
    </div>
  );

  const previewTable = (rows: DriverPreview[], caption: string) => {
    const sum = (pick: (row: DriverPreview) => number) => rows.reduce((acc, row) => acc + pick(row), 0);
    return (
      <DataTable
        caption={caption}
        columns={columns}
        rows={rows}
        getRowId={row => row.externalDriverId}
        density="compact"
        totals={{
          driver: t('inc.sum'),
          fare: money(sum(r => r.fareCents)),
          promotion: money(sum(r => r.promotionCents)),
          tips: money(sum(r => r.tipsCents)),
          cash: money(sum(r => r.cashCents)),
          difference: money(sum(r => r.differenceCents)),
        }}
      />
    );
  };
  const canConfirm = stage === 'preview' && canConfirmImport({
    rowCount: rows.length,
    blockingCount: blocking.length,
    importedWeekCount: importedWeeks.length,
    replaceChosen,
  });

  return (
    <Dialog open={isOpen} onOpenChange={open => { if (!open && !busy) close(); }}>
      <DialogContent className="max-w-4xl">
        <DialogHeader>
          <DialogTitle>{t('inc.uber.title')}</DialogTitle>
          <DialogDescription>
            {stage === 'preview' || stage === 'importing' ? t('inc.uber.previewIntro') : t('inc.uber.rangeIntro')}
          </DialogDescription>
        </DialogHeader>

        {problem && <Alert tone="critical" title={t('inc.uber.errorTitle')}>{problem}</Alert>}

        {stage === 'preview' && skipped.length > 0 && (
          <Alert tone="critical" title={t('import.earnings.skippedTitle')}>
            {t('import.earnings.skippedBody', {
              items: skipped.map(f => skippedFigureLabel(f, formatEuroCents)).join('; '),
            })}
          </Alert>
        )}

        {(stage === 'range' || stage === 'pulling') && (
          <div className="grid grid-cols-1 gap-4">
            {dayPicker}
            {periodProblem ? (
              <p role="alert" className="text-sm text-critical">
                {t(periodProblem, {
                  max: String(MAX_SELECTABLE_DAYS),
                  count: String(dayCount),
                })}
              </p>
            ) : (
              <p className="text-sm text-fg-muted">
                {tPlural({ one: 'inc.uber.daysCount.one', other: 'inc.uber.daysCount.other' }, dayCount)}
              </p>
            )}
          </div>
        )}

        {(stage === 'preview' || stage === 'importing') && pulled && (
          <div className="grid grid-cols-1 gap-4">
            {blocking.length > 0 && (
              <Alert tone="critical" title={t('inc.uber.blockedTitle')}>
                <p>{t('inc.uber.blockedBody')}</p>
                <ul className="mt-2 list-disc ps-5">
                  {blocking.map((b, i) => (
                    <li key={`${b.kind}-${b.externalDriverId ?? b.name}-${i}`}>
                      {blockedLine(b)}
                    </li>
                  ))}
                </ul>
              </Alert>
            )}
            {importedWeeks.length > 0 && (
              <Alert tone="caution" title={t('inc.uber.replace.title')}>
                <p>{t('inc.uber.replace.body')}</p>
                <ul className="mt-2 list-disc ps-5">
                  {importedWeeks.map(e => (
                    <li key={`i-${e.driverName}-${e.segment.from}`}>
                      {t('inc.uber.importedItem', existingVars(e, e.importedCount))}
                    </li>
                  ))}
                </ul>
                <label className={cn(rowClass(replaceChosen), 'mt-3')}>
                  <input
                    type="checkbox"
                    className={inputClass}
                    checked={replaceChosen}
                    disabled={busy}
                    onChange={event => setReplaceChosen(event.target.checked)}
                  />
                  <span className="font-medium text-fg">{t('inc.uber.replace.choice')}</span>
                </label>
              </Alert>
            )}
            {manualWeeks.length > 0 && (
              <Alert tone="caution" title={t('inc.uber.manualTitle')}>
                <p>{t('inc.uber.manualBody')}</p>
                <ul className="mt-2 list-disc ps-5">
                  {manualWeeks.map(e => (
                    <li key={`m-${e.driverName}-${e.segment.from}`}>
                      {t('inc.uber.manualItem', existingVars(e, e.manualCount))}
                    </li>
                  ))}
                </ul>
              </Alert>
            )}
            {split && split.booked.length > 0 && (
              <Alert tone="neutral" title={t('inc.uber.withoutDriverTitle')}>
                <p>{t('inc.uber.withoutDriverBody', {
                  names: [...new Set(split.booked.map(b => b.earner.name))].join(', '),
                })}</p>
              </Alert>
            )}
            {(!pulled.existingComplete || !pulled.storedUberComplete) && (
              <Alert tone="caution">{t('inc.uber.existingUnchecked')}</Alert>
            )}
            {blocking.length === 0 && rows.length === 0 && (
              <Alert tone="caution">{t('inc.uber.nothingToImport')}</Alert>
            )}

            <Tabs value={view} onValueChange={value => setView(value as PreviewView)}>
              <TabsList aria-label={t('inc.uber.tabsLabel')}>
                <TabsTrigger value="weekly">{t('inc.uber.tab.weekly')}</TabsTrigger>
                <TabsTrigger value="monthly">{t('inc.uber.tab.monthly')}</TabsTrigger>
              </TabsList>
              <TabsContent value="weekly" className="grid grid-cols-1 gap-6 pt-4">
                {weekly.map(w => (
                  <section key={w.segment.from} className="grid grid-cols-1 gap-2">
                    <h3 className="text-sm font-semibold text-fg">{weekHeading(w.segment, w.weekNumber)}</h3>
                    {previewTable(w.drivers, weekHeading(w.segment, w.weekNumber))}
                  </section>
                ))}
              </TabsContent>
              <TabsContent value="monthly" className="grid grid-cols-1 gap-6 pt-4">
                {months.map(m => {
                  const heading = tPlural(
                    { one: 'inc.uber.monthHeading.one', other: 'inc.uber.monthHeading.other' },
                    m.weeks.length,
                    { month: monthName(m.month), year: String(m.year) },
                  );
                  return (
                    <section key={`${m.year}-${m.month}`} className="grid grid-cols-1 gap-2">
                      <h3 className="text-sm font-semibold text-fg">{heading}</h3>
                      <p className="text-xs text-fg-subtle">
                        {t('inc.uber.monthWeeks', {
                          weeks: m.weeks.map(w => weekHeading(w.segment, w.weekNumber)).join(' · '),
                        })}
                      </p>
                      {previewTable(m.drivers, heading)}
                    </section>
                  );
                })}
              </TabsContent>
            </Tabs>
          </div>
        )}

        <DialogFooter>
          {(stage === 'range' || stage === 'pulling') && (
            <>
              <Button variant="secondary" onClick={close} disabled={busy}>{t('common.cancel')}</Button>
              <Button onClick={pull} disabled={!canPull || busy}>
                {stage === 'pulling' ? <Loader2 aria-hidden className="animate-spin" /> : <Download aria-hidden />}
                {stage === 'pulling' ? t('inc.uber.loading') : t('inc.uber.load')}
              </Button>
            </>
          )}
          {(stage === 'preview' || stage === 'importing') && (
            <>
              <Button variant="secondary" onClick={() => { setStage('range'); setPulled(null); setProblem(null); }} disabled={busy}>
                {t('inc.uber.changeRange')}
              </Button>
              <Button onClick={confirm} disabled={!canConfirm || busy}>
                {stage === 'importing' && <Loader2 aria-hidden className="animate-spin" />}
                {stage === 'importing' ? t('inc.uber.importing') : t('inc.uber.confirm', { count: String(rows.length) })}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export default UberEarningsImportModal;
