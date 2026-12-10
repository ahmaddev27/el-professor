import { useEffect, useState } from 'react';
import { DownloadCloud } from 'lucide-react';
import { supabase } from '../lib/supabase';
import { useSuperAdmin } from '../contexts/SuperAdminContext';
import { useTranslation } from '../contexts/LanguageContext';
import { Alert, Badge, Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui';
import {
  UBER_TRIPS_HELD_REASON_KEYS, germanDay, isDocumentedUnruledWord, isInterruptedRun, parseUnknownStatusDetail,
  uberTripsOutcomeKey, uberTripsOutcomeTone,
} from '../lib/uberTripsOutcomeLabels';

export interface TripsPullRun {
  day_key: string;
  occurrence_day: string;
  outcome: string | null;
  detail?: string | null;
  claimed_at?: string | null;
  rows_needs_review?: number | null;
  held_back: Array<{ reason?: string }> | null;
}

type State =
  | { phase: 'loading' }
  | { phase: 'failed' }
  | { phase: 'hidden' }
  | { phase: 'ready'; runs: TripsPullRun[] };

const RUN_LIMIT = 40;

/** The newest run, and the days its morning held back (one entry per day). */
export function summariseRuns(runs: readonly TripsPullRun[]) {
  const latest = runs[0] ?? null;
  const held = latest
    ? runs.filter((r) => r.occurrence_day === latest.occurrence_day && (r.held_back?.length ?? 0) > 0)
    : [];
  const unknown = latest
    ? runs.filter((r) => r.occurrence_day === latest.occurrence_day && r.outcome === 'unknown_status')
    : [];
  return { latest, held, unknown };
}

/**
 * The last Uber trips pull of the company, drawn only when it has a Reidey
 * connection (the read DataImportPage uses: `partner_connections` not revoked).
 * A failed read says so; it never claims "no pull yet" or "not connected".
 */
export function UberTripsPullCard() {
  const { t } = useTranslation();
  const { effectiveCompanyId: companyId } = useSuperAdmin();
  const [state, setState] = useState<State>({ phase: 'loading' });

  useEffect(() => {
    if (!companyId) { setState({ phase: 'hidden' }); return; }
    let live = true;
    void (async () => {
      try {
        const conn = await supabase.from('partner_connections').select('id')
          .eq('company_id', companyId).neq('status', 'revoked').limit(1);
        if (conn.error) throw conn.error;
        if ((conn.data ?? []).length === 0) { if (live) setState({ phase: 'hidden' }); return; }
        const runs = await supabase.from('uber_trip_pull_runs')
          .select('day_key, occurrence_day, outcome, detail, claimed_at, rows_needs_review, held_back')
          .eq('company_id', companyId)
          .order('occurrence_day', { ascending: false }).order('day_key', { ascending: false })
          .limit(RUN_LIMIT);
        if (runs.error) throw runs.error;
        if (live) setState({ phase: 'ready', runs: (runs.data ?? []) as TripsPullRun[] });
      } catch {
        if (live) setState({ phase: 'failed' });
      }
    })();
    return () => { live = false; };
  }, [companyId]);

  if (state.phase === 'hidden' || state.phase === 'loading') return null;
  return (
    <Card className="font-ui">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-[15px]">
          <DownloadCloud aria-hidden className="size-4 text-brand-text" />
          {t('imp.pull.card.title')}
        </CardTitle>
        <CardDescription>{t('imp.pull.card.body')}</CardDescription>
        <CardDescription>{t('imp.pull.card.sharedPause')}</CardDescription>
      </CardHeader>
      <CardContent className="grid grid-cols-1 gap-3">
        {state.phase === 'failed' ? <Alert tone="critical">{t('imp.pull.card.loadFailed')}</Alert> : <RunSummary runs={state.runs} />}
      </CardContent>
    </Card>
  );
}

function RunSummary({ runs }: { runs: TripsPullRun[] }) {
  const { t, tPlural } = useTranslation();
  const { latest, held, unknown } = summariseRuns(runs);
  if (!latest) return <p className="text-sm text-fg-muted">{t('imp.pull.card.none')}</p>;
  return (
    <>
      <p className="flex flex-wrap items-center gap-2 text-sm text-fg">
        <span className="font-medium">{t('imp.pull.card.lastRun')}</span>
        <bdi dir="ltr" className="tabular-nums">{germanDay(latest.day_key)}</bdi>
        <OutcomeBadge outcome={latest.outcome} claimedAt={latest.claimed_at} />
      </p>
      {(latest.rows_needs_review ?? 0) > 0 ? (
        <div className="grid grid-cols-1 gap-1">
          <p className="flex flex-wrap items-baseline gap-2 text-sm text-fg">
            <bdi dir="ltr" className="tabular-nums">{latest.rows_needs_review}</bdi>
            <span>{tPlural({
              one: 'imp.pull.card.reviewCount.one', other: 'imp.pull.card.reviewCount.other',
            }, latest.rows_needs_review ?? 0)}</span>
          </p>
          <p className="text-[13px] text-fg-muted">{t('imp.pull.card.reviewHintRuled')}</p>
        </div>
      ) : null}
      {unknown.length > 0 ? <UnknownDays runs={unknown} /> : null}
      {held.length > 0 ? (
        <div className="grid grid-cols-1 gap-1">
          <p className="text-[13px] font-semibold text-fg-muted">{t('imp.pull.card.heldTitle')}</p>
          <ul className="grid grid-cols-1 gap-1 text-sm text-fg">
            {held.map((r) => (
              <li key={r.day_key} className="flex flex-wrap items-baseline gap-2">
                <bdi dir="ltr" className="tabular-nums">{germanDay(r.day_key)}</bdi>
                <span className="text-fg-muted">{heldReason(t, r)}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </>
  );
}

function UnknownDays({ runs }: { runs: TripsPullRun[] }) {
  const { t, tPlural } = useTranslation();
  return (
    <div className="grid grid-cols-1 gap-1">
      <p className="text-[13px] font-semibold text-fg-muted">{t('imp.pull.card.unknownTitle')}</p>
      <ul className="grid grid-cols-1 gap-2 text-sm text-fg">
        {runs.map((r) => {
          const d = parseUnknownStatusDetail(r.detail);
          return (
            <li key={r.day_key} className="grid grid-cols-1 gap-1">
              <span className="flex flex-wrap items-baseline gap-2">
                <bdi dir="ltr" className="tabular-nums">{germanDay(r.day_key)}</bdi>
                {d ? (
                  <>
                    <bdi dir="ltr" className="font-mono text-[13px]">{d.word}</bdi>
                    <bdi dir="ltr" className="tabular-nums">{d.count}</bdi>
                    <span className="text-fg-muted">{tPlural({
                      one: 'imp.pull.card.unknownTrips.one', other: 'imp.pull.card.unknownTrips.other',
                    }, d.count)}</span>
                  </>
                ) : null}
              </span>
              {d ? (
                <span className="text-[13px] text-fg-muted">
                  {t(isDocumentedUnruledWord(d.word) ? 'imp.pull.card.unknownDocumented' : 'imp.pull.card.unknownUndocumented')}
                </span>
              ) : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function heldReason(t: ReturnType<typeof useTranslation>['t'], run: TripsPullRun): string {
  const code = run.held_back?.[0]?.reason ?? '';
  return Object.prototype.hasOwnProperty.call(UBER_TRIPS_HELD_REASON_KEYS, code)
    ? t(UBER_TRIPS_HELD_REASON_KEYS[code as keyof typeof UBER_TRIPS_HELD_REASON_KEYS])
    : code;
}

function OutcomeBadge({ outcome, claimedAt }: { outcome: string | null; claimedAt?: string | null }) {
  const { t } = useTranslation();
  if (isInterruptedRun(outcome, claimedAt, Date.now())) {
    return <Badge tone="caution">{t('imp.pull.card.interrupted')}</Badge>;
  }
  if (outcome === null) return <Badge tone="neutral">{t('imp.pull.card.running')}</Badge>;
  const key = uberTripsOutcomeKey(outcome);
  return <Badge tone={uberTripsOutcomeTone(outcome)}>{key ? t(key) : outcome}</Badge>;
}
