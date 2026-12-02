import React, { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Truck } from 'lucide-react';
import { supabase } from '../lib/supabase';
import { useSuperAdmin } from '../contexts/SuperAdminContext';
import { useTranslation } from '../contexts/LanguageContext';
import { parsePlacedDrivers, placedNames } from '../lib/placedDrivers';
import { germanDay } from '../../supabase/functions/_shared/abrechnung-schedule-core';
import {
  isFailure,
  isGap,
  isPlacementBlockReason,
  type PlacementBlockReason,
} from '../../supabase/functions/_shared/uber-pull-core';
import type { TranslationKey } from '../i18n';
import { Alert, Badge, Button, Card, CardContent, CardHeader, CardTitle, formatEuroCents } from './ui';

/**
 * The Uber pull is the platform's job, not a setting (owner, 30.11.2026): every
 * connected, active company is pulled at 06:00 Europe/Berlin for the last seven
 * completed days, so Uber's later corrections are taken in. This card therefore
 * only reads: the schedule row (`enabled = false` means the platform paused it)
 * and `uber_pull_runs`. It writes nothing, and the database refuses a client
 * write to the schedule anyway.
 *
 * A claim that never got an outcome is a failure: it is a crash, and showing it
 * as "pending" would hide it.
 */

/** What the screen says when the night could not place a new Uber driver, per reason. */
const UNLINKED_REASON_KEY: Record<PlacementBlockReason, TranslationKey> = {
  too_many: 'settings.uberPull.runs.unlinkedReason.too_many',
  name_taken: 'settings.uberPull.runs.unlinkedReason.name_taken',
  name_ambiguous: 'settings.uberPull.runs.unlinkedReason.name_ambiguous',
  name_inactive: 'settings.uberPull.runs.unlinkedReason.name_inactive',
  name_missing: 'settings.uberPull.runs.unlinkedReason.name_missing',
  rejected: 'settings.uberPull.runs.unlinkedReason.rejected',
  unlinked: 'settings.uberPull.runs.unlinkedReason.unlinked',
  limit_reached: 'settings.uberPull.runs.unlinkedReason.limit_reached',
  company_blocked: 'settings.uberPull.runs.unlinkedReason.company_blocked',
  run_not_open: 'settings.uberPull.runs.unlinkedReason.run_not_open',
};

interface RunRow {
  id: string;
  day_key: string;
  /** The 06:00 morning a daily claim belongs to; null for the older first/recheck rows. */
  occurrence_day: string | null;
  /** Drivers skipped that day, with why. */
  held_back: unknown;
  outcome: string | null;
  detail: string | null;
  rows_written: number;
  rows_deleted: number;
  driver_count: number;
  /**
   * Earners Reidey could not place that day. `booked: true` (since 02.12.2026):
   * their earnings were written without a driver; without it none arrived.
   */
  unmatched: Array<{ name: string; trips: number | null; booked?: boolean }>;
  /** Figures below zero that were not imported: income.amount cannot hold them. */
  skipped: Array<{ name: string; type: 'umsatz' | 'aktionen' | 'trinkgeld' | 'bargeld'; cents: number }>;
  /** Drivers the pull created or linked itself that day; read through `parsePlacedDrivers`. */
  placed_drivers?: unknown;
  /** Uber earners the day was written without; read through `parseUnlinked`. */
  unlinked?: unknown;
}

/** Three mornings of seven days each. */
const RUNS_SHOWN = 21;

const HELD_KEYS = {
  manual_rows: 'settings.uberPull.runs.heldManual',
  week_imported: 'settings.uberPull.runs.heldWeek',
  driver_rows_unreported: 'settings.uberPull.runs.heldDriverRows',
} as const;

interface HeldBack { name: string; reason: keyof typeof HELD_KEYS }

/** Anything but the reasons the job writes is dropped: a guessed sentence would be a claim. */
function parseHeldBack(value: unknown): HeldBack[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is HeldBack => {
    const h = item as Partial<HeldBack> | null;
    return typeof h?.name === 'string' && typeof h.reason === 'string' && h.reason in HELD_KEYS;
  });
}

const UNLINKED_WORD_KEYS = {
  name_ambiguous: 'settings.uberPull.unlinkedReason.name_ambiguous',
  name_inactive: 'settings.uberPull.unlinkedReason.name_inactive',
  name_taken: 'settings.uberPull.unlinkedReason.name_taken',
  name_missing: 'settings.uberPull.unlinkedReason.name_missing',
  rejected: 'settings.uberPull.unlinkedReason.rejected',
  unlinked: 'settings.uberPull.unlinkedReason.unlinked',
  too_many: 'settings.uberPull.unlinkedReason.too_many',
  limit_reached: 'settings.uberPull.unlinkedReason.limit_reached',
  company_blocked: 'settings.uberPull.unlinkedReason.company_blocked',
  run_not_open: 'settings.uberPull.unlinkedReason.run_not_open',
  not_linked: 'settings.uberPull.unlinkedReason.not_linked',
} as const;

interface UnlinkedEarner { name: string; reason: keyof typeof UNLINKED_WORD_KEYS }

/** A reason this build does not know reads as `not_linked`: the name still matters, a guessed cause would be a claim. */
function parseUnlinked(value: unknown): UnlinkedEarner[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const u = item as { name?: unknown; reason?: unknown } | null;
    if (typeof u?.name !== 'string' || u.name === '') return [];
    const reason = typeof u.reason === 'string' && u.reason in UNLINKED_WORD_KEYS
      ? (u.reason as UnlinkedEarner['reason'])
      : 'not_linked';
    return [{ name: u.name, reason }];
  });
}

/** Domain vocabulary: the four income types stay German in both languages. */
const FIGURE_WORDS = { umsatz: 'Umsatz', aktionen: 'Aktionen', trinkgeld: 'Trinkgeld', bargeld: 'Bargeld' } as const;

const OUTCOME_KEYS = {
  imported: 'settings.uberPull.outcome.imported',
  imported_with_gap: 'settings.uberPull.outcome.imported_with_gap',
  nothing_to_import: 'settings.uberPull.outcome.nothing_to_import',
  blocked_unlinked: 'settings.uberPull.outcome.blocked_unlinked',
  blocked_unmatched: 'settings.uberPull.outcome.blocked_unmatched',
  unchanged: 'settings.uberPull.outcome.unchanged',
  already_imported: 'settings.uberPull.outcome.already_imported',
  not_connected: 'settings.uberPull.outcome.not_connected',
  seal_unreadable: 'settings.uberPull.outcome.seal_unreadable',
  token_rejected: 'settings.uberPull.outcome.token_rejected',
  partner_refused: 'settings.uberPull.outcome.partner_refused',
  partner_unavailable: 'settings.uberPull.outcome.partner_unavailable',
  partner_malformed: 'settings.uberPull.outcome.partner_malformed',
  company_blocked: 'settings.uberPull.outcome.company_blocked',
  refused: 'settings.uberPull.outcome.refused',
  failed: 'settings.uberPull.outcome.failed',
} as const;

const UberPullScheduleCard: React.FC<{ readOnly?: boolean }> = () => {
  const { t } = useTranslation();
  const { effectiveCompanyId: companyId } = useSuperAdmin();
  const [paused, setPaused] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [runs, setRuns] = useState<RunRow[]>([]);
  const [runsFailed, setRunsFailed] = useState(false);

  const load = useCallback(async () => {
    if (!companyId) return;
    setLoading(true);
    setLoadFailed(false);
    setRunsFailed(false);
    const schedule = await supabase
      .from('uber_pull_schedules')
      .select('enabled')
      .eq('company_id', companyId)
      .maybeSingle();
    if (schedule.error) setLoadFailed(true);
    setPaused(schedule.data?.enabled === false);

    const history = await supabase
      .from('uber_pull_runs')
      .select('id, day_key, occurrence_day, held_back, outcome, detail, rows_written, rows_deleted, driver_count, unmatched, skipped, placed_drivers, unlinked')
      .eq('company_id', companyId)
      .eq('pass', 'daily')
      .order('occurrence_day', { ascending: false })
      .order('day_key', { ascending: false })
      .limit(RUNS_SHOWN);
    if (history.error) {
      setRuns([]);
      setRunsFailed(true);
    } else {
      setRuns((history.data ?? []) as RunRow[]);
    }
    setLoading(false);
  }, [companyId]);

  useEffect(() => { load(); }, [load]);

  const failures = runs.filter((run) => isFailure(run.outcome));

  const body = loadFailed ? (
    <Alert tone="critical" title={t('settings.uberPull.loadFailed')}>
      <Button type="button" variant="secondary" onClick={load}>{t('settings.uberPull.retry')}</Button>
    </Alert>
  ) : (
    <div className="grid grid-cols-1 gap-4">
      <p className="text-sm text-fg-muted">{t('settings.uberPull.auto.body')}</p>
      {paused && (
        <Alert tone="caution" title={t('settings.uberPull.auto.pausedTitle')}>
          {t('settings.uberPull.auto.paused')}
        </Alert>
      )}
      <RunHistory runs={runs} failures={failures.length} loading={loading} failed={runsFailed} onRetry={load} />
    </div>
  );

  return (
    <Card>
      <CardHeader className="justify-start gap-2">
        <Truck aria-hidden className="size-5 text-brand-text" />
        <CardTitle>{t('settings.uberPull.title')}</CardTitle>
      </CardHeader>
      <CardContent>{body}</CardContent>
    </Card>
  );
};

interface RunHistoryProps {
  runs: RunRow[];
  failures: number;
  loading: boolean;
  failed: boolean;
  onRetry: () => void;
}

/** Runs grouped by the morning that pulled them, newest first; the list arrives sorted. */
function mornings(runs: RunRow[]): Array<{ morning: string | null; rows: RunRow[] }> {
  const groups: Array<{ morning: string | null; rows: RunRow[] }> = [];
  for (const run of runs) {
    const last = groups[groups.length - 1];
    if (last && last.morning === run.occurrence_day) last.rows.push(run);
    else groups.push({ morning: run.occurrence_day, rows: [run] });
  }
  return groups;
}

/** What became of each pulled day. An empty list and a failed read are different claims. */
const RunHistory: React.FC<RunHistoryProps> = ({ runs, failures, loading, failed, onRetry }) => {
  const { t, tPlural } = useTranslation();
  if (loading) return null;
  const gaps = runs.filter((run) => isGap(run.outcome)).length;

  let content: React.ReactNode;
  if (failed) {
    content = (
      <Alert tone="critical" title={t('settings.uberPull.runs.loadFailed')}>
        <Button type="button" variant="secondary" onClick={onRetry}>{t('settings.uberPull.retry')}</Button>
      </Alert>
    );
  } else if (runs.length === 0) {
    content = <p className="text-fg-subtle">{t('settings.uberPull.runs.empty')}</p>;
  } else {
    content = (
      <>
        {failures > 0 && (
          <Alert
            tone="critical"
            title={tPlural({
              one: 'settings.uberPull.runs.failedOne',
              other: 'settings.uberPull.runs.failedOther',
            }, failures)}
          >
            {t('settings.uberPull.runs.failedBodyDaily')}
          </Alert>
        )}
        {gaps > 0 && (
          <Alert
            tone="caution"
            title={tPlural({
              one: 'settings.uberPull.runs.gapOne',
              other: 'settings.uberPull.runs.gapOther',
            }, gaps)}
          >
            {t('settings.uberPull.runs.gapBody')}
          </Alert>
        )}
        {mornings(runs).map(({ morning, rows }) => (
          <div key={morning ?? 'older'} className="grid grid-cols-1 gap-2">
            {morning && (
              <h4 className="text-xs font-medium text-fg-muted">
                {t('settings.uberPull.runs.morning', { date: germanDay(morning) })}
              </h4>
            )}
            <ul className="m-0 grid list-none grid-cols-1 gap-2 p-0">
              {rows.map((run) => <RunLine key={run.id} run={run} />)}
            </ul>
          </div>
        ))}
      </>
    );
  }

  return (
    <section aria-live="polite" className="grid grid-cols-1 gap-2 rounded-md border border-border bg-canvas p-4 text-sm text-fg">
      <h3 className="font-medium">{t('settings.uberPull.runs.title')}</h3>
      {content}
    </section>
  );
};

const RunLine: React.FC<{ run: RunRow }> = ({ run }) => {
  const { t, tPlural } = useTranslation();
  const placed = parsePlacedDrivers(run.placed_drivers);
  const created = placedNames(placed, 'created');
  const linked = placedNames(placed, 'linked');
  const failure = isFailure(run.outcome);
  const gap = isGap(run.outcome);
  const outcomeKey = run.outcome && run.outcome in OUTCOME_KEYS
    ? OUTCOME_KEYS[run.outcome as keyof typeof OUTCOME_KEYS]
    : 'settings.uberPull.outcome.open';
  const held = parseHeldBack(run.held_back);
  const unlinked = parseUnlinked(run.unlinked);
  const unmatched = Array.isArray(run.unmatched) ? run.unmatched : [];
  const missing = unmatched.filter((u) => u.booked !== true);
  // An earner the writer held back (a driver's rows on that day) was marked
  // booked but not written: it is named on its held-back line instead.
  const heldNames = new Set(held.map((h) => h.name));
  const booked = unmatched.filter((u) => u.booked === true && !heldNames.has(u.name.trim()));
  const withTrips = (list: typeof unmatched) =>
    list.map((u) => (u.trips === null ? u.name : `${u.name} (${u.trips})`)).join(', ');
  const counts = run.outcome === 'imported' || gap
    ? t('settings.uberPull.runs.counts', { rows: run.rows_written, drivers: run.driver_count })
    : null;

  return (
    <li className="grid grid-cols-1 gap-1 sm:flex sm:items-center sm:gap-3">
      <span className="tabular-nums font-medium">{germanDay(run.day_key)}</span>
      <Badge tone={failure ? 'critical' : gap ? 'caution' : 'positive'}>
        {failure || gap ? <AlertTriangle aria-hidden /> : <CheckCircle2 aria-hidden />}
        {t(outcomeKey)}
      </Badge>
      {counts && <span className="text-fg-subtle">{counts}</span>}
      {run.rows_deleted > 0 && (
        <span className="text-fg-subtle">{t('settings.uberPull.runs.replaced', { count: run.rows_deleted })}</span>
      )}
      {held.map((h) => (
        <span key={`${h.name}-${h.reason}`} className="min-w-0 break-words text-fg-subtle">
          {t(HELD_KEYS[h.reason], { name: h.name })}
        </span>
      ))}
      {booked.length > 0 && (
        <span className="min-w-0 break-words text-fg-subtle">
          {t('settings.uberPull.runs.bookedWithoutDriver', { names: withTrips(booked) })}
        </span>
      )}
      {gap && missing.length > 0 && (
        <span className="min-w-0 break-words text-fg">
          {t('settings.uberPull.runs.gapNames', { names: withTrips(missing) })}
        </span>
      )}
      {gap && run.skipped.length > 0 && (
        <span className="min-w-0 break-words text-fg">
          {t('settings.uberPull.runs.skippedNames', {
            items: run.skipped.map((f) => `${f.name}: ${FIGURE_WORDS[f.type]} ${formatEuroCents(f.cents)}`).join('; '),
          })}
        </span>
      )}
      {gap && unlinked.length > 0 && (
        <>
          <span className="min-w-0 break-words text-fg">
            {t('settings.uberPull.runs.unlinkedNames', {
              items: unlinked.map((u) => `${u.name} (${t(UNLINKED_WORD_KEYS[u.reason])})`).join('; '),
            })}
          </span>
          <span className="min-w-0 break-words text-fg-subtle">{t('settings.uberPull.runs.unlinkedFix')}</span>
        </>
      )}
      {created.length > 0 && (
        <span className="min-w-0 break-words text-fg">
          {tPlural({
            one: 'settings.uberPull.runs.createdOne',
            other: 'settings.uberPull.runs.createdOther',
          }, created.length, { names: created.join(', ') })}
        </span>
      )}
      {linked.length > 0 && (
        <span className="min-w-0 break-words text-fg">
          {tPlural({
            one: 'settings.uberPull.runs.linkedOne',
            other: 'settings.uberPull.runs.linkedOther',
          }, linked.length, { names: linked.join(', ') })}
        </span>
      )}
      {run.outcome === 'blocked_unlinked' && (
        <span className="min-w-0 break-words text-fg-subtle">
          {isPlacementBlockReason(run.detail)
            ? t(UNLINKED_REASON_KEY[run.detail])
            : t('settings.uberPull.runs.unlinkedHint')}
        </span>
      )}
      {failure && run.detail && run.outcome !== 'blocked_unlinked' && (
        <span className="min-w-0 break-words text-fg-subtle">{run.detail}</span>
      )}
    </li>
  );
};

export default UberPullScheduleCard;
