import { useMemo } from 'react';
import { Download } from 'lucide-react';
import { Alert, Button, Card, CardContent, CardDescription, CardHeader, CardTitle, KpiCard, formatDate, formatEuroCents, formatNumber } from '../ui';
import { useTranslation } from '../../contexts/LanguageContext';
import type { TranslationKey } from '../../i18n';
import { engineText } from '../../i18n/engineMessage';
import { NOTE_RIDE_REASON_TEXT } from '../../utils/simulatedRides/noteRides';
import type { FareTariffRecord, StandardTariffReason } from '../../utils/simulatedRides/fareTariff';
import type { FullMonthResult } from '../../utils/simulatedRides/fullMonth';
import { verifyMonth, type CheckOutcome, type ExportVerdict, type VerificationCheck } from '../../utils/simulatedRides/monthVerification';
import type { FinancialReason, FinancialStatus } from '../../utils/simulatedRides/reconciliation';
import { bookRealTrips } from '../../utils/simulatedRides/monthClosing';
import { NoteObligationsPanel } from './NoteObligationsPanel';
import { SimulatedBadge } from './SimulatedBadge';
import { RoutingSummary } from './RoutingSummary';

/**
 * The calendar-month report on screen. A month whose own read-back found a
 * violation is shown as an error and offers no download: a file is the thing
 * that gets passed on, so it must not exist for a month that broke a rule.
 *
 * Round 6 keeps two answers apart that used to read as one: whether the month
 * was **generated** (its rules held) and whether it is **validated for
 * export** (every mandatory check passed, routes included). A month built on
 * the straight-line estimate is generated and never validated, and the screen
 * says which checks could not be made. The empty drives are
 * counted here as what they are — internal, in the operational report — and
 never beside the Fahrtenbuch's own figures.
 */
interface Props {
  result: FullMonthResult;
  onDownload: () => void;
  onDownloadOperational: () => void;
  /** Round 8: the month's closing, real trips beside the simulated ones. */
  onDownloadClosing: () => void;
  /** 08.12.2026: the Fahrtenbuch workbook and one Stundennachweis per driver, in one ZIP. */
  onDownloadZip: () => void;
}

/** The fallback reason of the fare tariff, as the screen says it (the engine carries the code). */
const TARIFF_STANDARD_KEY: Record<StandardTariffReason, TranslationKey> = {
  too_few_trips: 'simrides.cal.result.tariffTooFew',
  not_read: 'simrides.cal.result.tariffNotRead',
  implausible_fit: 'simrides.cal.result.tariffImplausible',
};

/** One line: which tariff priced the simulated fares (01.12.2026). The figures are in the reports. */
export function TariffLine({ record }: { record: FareTariffRecord }) {
  const { t } = useTranslation();
  const text = record.source === 'measured'
    ? t('simrides.cal.result.tariffMeasured', {
      count: formatNumber(record.trips, 0), from: formatDate(record.window.firstDay), to: formatDate(record.window.lastDay),
    })
    : t(TARIFF_STANDARD_KEY[record.reason], { count: formatNumber(record.trips ?? 0, 0) });
  return <p className="text-sm text-fg-muted" data-testid="simrides-tariff-line">{text}</p>;
}

const VERDICT_TONE: Record<ExportVerdict, 'positive' | 'caution' | 'critical'> = {
  VALIDATED_FOR_EXPORT: 'positive',
  VERIFICATION_INCOMPLETE: 'caution',
  NOT_VALIDATED: 'critical',
};

const VERDICT_KEY: Record<ExportVerdict, TranslationKey> = {
  VALIDATED_FOR_EXPORT: 'simrides.cal.verdict.validated',
  VERIFICATION_INCOMPLETE: 'simrides.cal.verdict.incomplete',
  NOT_VALIDATED: 'simrides.cal.verdict.notValidated',
};

const CHECK_KEY: Record<VerificationCheck['code'], TranslationKey> = {
  rules: 'simrides.cal.check.code.rules',
  shift_limits: 'simrides.cal.check.code.shiftLimits',
  routing_measured: 'simrides.cal.check.code.routingMeasured',
  route_pairs: 'simrides.cal.check.code.routePairs',
  repositioning: 'simrides.cal.check.code.repositioning',
  reconciliation: 'simrides.cal.check.code.reconciliation',
  amounts_readable: 'simrides.cal.check.code.amountsReadable',
  events_reviewed: 'simrides.cal.check.code.eventsReviewed',
  drivers_planned: 'simrides.cal.check.code.driversPlanned',
  base_configured: 'simrides.cal.check.code.baseConfigured',
  real_trips_kept: 'simrides.cal.check.code.realTripsKept',
  note_rides_placed: 'simrides.cal.check.code.noteRidesPlaced',
  tips_backed: 'simrides.cal.check.code.tipsBacked',
  rides_generated: 'simrides.cal.check.code.ridesGenerated',
};

const OUTCOME_KEY: Record<CheckOutcome, TranslationKey> = {
  passed: 'simrides.cal.check.passed',
  failed: 'simrides.cal.check.failed',
  not_verified: 'simrides.cal.check.notVerified',
};

function decisionCounts(result: FullMonthResult) {
  const out = { accepted: 0, review: 0, excluded: 0 };
  for (const d of result.decisions) {
    if (d.outcome === 'accepted') out.accepted += d.count;
    else if (d.outcome === 'accepted_with_review') out.review += d.count;
    else out.excluded += d.count;
  }
  return out;
}

const FIN_TONE: Record<FinancialStatus, 'positive' | 'caution' | 'critical'> = {
  RECONCILED: 'positive',
  CONFIGURATION_REQUIRED: 'caution',
  INCOMPLETE: 'caution',
  FAILED: 'critical',
};

const FIN_STATUS_KEY: Record<FinancialStatus, TranslationKey> = {
  RECONCILED: 'simrides.cal.fin.status.RECONCILED',
  CONFIGURATION_REQUIRED: 'simrides.cal.fin.status.CONFIGURATION_REQUIRED',
  INCOMPLETE: 'simrides.cal.fin.status.INCOMPLETE',
  FAILED: 'simrides.cal.fin.status.FAILED',
};

const FIN_REASON_KEY: Record<FinancialReason, TranslationKey> = {
  tip_mismatch: 'simrides.cal.fin.reason.tip_mismatch',
  uber_not_read: 'simrides.cal.fin.reason.uber_not_read',
  no_uber_figures: 'simrides.cal.fin.reason.no_uber_figures',
  uber_row_issues: 'simrides.cal.fin.reason.uber_row_issues',
  hand_rows: 'simrides.cal.fin.reason.hand_rows',
  tip_conflict: 'simrides.cal.fin.reason.tip_conflict',
  tip_week_across_boundary: 'simrides.cal.fin.reason.tip_week_across_boundary',
  tip_negative: 'simrides.cal.fin.reason.tip_negative',
  tip_no_simulated_ride: 'simrides.cal.fin.reason.tip_no_simulated_ride',
  share_not_computable: 'simrides.cal.fin.reason.share_not_computable',
  uber_negative_figure: 'simrides.cal.fin.reason.uber_negative_figure',
  uber_day_in_period: 'simrides.cal.fin.reason.uber_day_in_period',
  week_across_boundary: 'simrides.cal.fin.reason.week_across_boundary',
  simulated_without_uber: 'simrides.cal.fin.reason.simulated_without_uber',
  share_not_configured: 'simrides.cal.fin.reason.share_not_configured',
  share_setting_invalid: 'simrides.cal.fin.reason.share_setting_invalid',
};

/**
 * The money against Uber (section 5 and 6), apart from the export verdict
 * (D10). The share is shown as computed and never as booked, and a status
 * that is not a full reconciliation says which figures are open.
 */
function FinancialBlock({ result }: { result: FullMonthResult }) {
  const { t } = useTranslation();
  const fin = result.financial;
  return (
    <Alert tone={FIN_TONE[fin.status]} title={`${t('simrides.cal.fin.title')} - ${fin.status}: ${t(FIN_STATUS_KEY[fin.status])}`}>
      <p>{t('simrides.cal.fin.separate')}</p>
      <div className="mt-3 grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <KpiCard label={t('simrides.cal.fin.umsatz')} value={formatEuroCents(fin.totals.umsatzCents)} />
        <KpiCard label={t('simrides.cal.fin.share')} value={formatEuroCents(fin.totals.shareCents)} caption={t('simrides.cal.fin.shareCaption')} />
        <KpiCard label={t('simrides.cal.fin.tipsImported')} value={formatEuroCents(fin.totals.tipsImportedCents)} />
        <KpiCard label={t('simrides.cal.fin.tipsAllocated')} value={formatEuroCents(fin.totals.tipsAllocatedCents)} />
        <KpiCard label={t('simrides.cal.fin.tipsUnallocated')} value={formatEuroCents(fin.totals.tipsUnallocatedCents)} />
        <KpiCard label={t('simrides.cal.fin.tipsRemainder')} value={formatEuroCents(fin.totals.tipsRemainderCents)} caption={t('simrides.cal.fin.tipsRemainderCaption')} />
      </div>
      <ul className="mt-3 grid grid-cols-1 gap-1">
        {fin.reasons.map(r => <li key={r}>{t(FIN_REASON_KEY[r])}</li>)}
      </ul>
      <p className="mt-2 text-xs text-fg-subtle">{t('simrides.cal.fin.shareMeaning')}</p>
    </Alert>
  );
}

/** A ride typed on a note that is not in the file, with the note's day, the driver and the reason in the UI language. */
function NoteRidesNotPlaced({ result }: { result: FullMonthResult }) {
  const { t } = useTranslation();
  const rows = result.noteRides.rows.filter(r => !r.placed && r.reason !== null);
  if (rows.length === 0) return null;
  return (
    <Alert tone="caution" title={t('simrides.cal.noteRide.notPlaced', { count: rows.length, total: result.noteRides.seen })}>
      <ul className="mt-2 grid grid-cols-1 gap-1">
        {rows.map(r => (
          <li key={r.ride.id}>
            {t('simrides.cal.noteRide.rowDayDriver', {
              day: r.day === null ? '—' : formatDate(r.day),
              driver: r.driverName || '—',
              reason: engineText(t, NOTE_RIDE_REASON_TEXT[r.reason as keyof typeof NOTE_RIDE_REASON_TEXT], `simrides.cal.noteRide.reason.${r.reason}`),
            })}
          </li>
        ))}
      </ul>
    </Alert>
  );
}

function VerificationBlock({ result }: { result: FullMonthResult }) {
  const { t } = useTranslation();
  const verification = useMemo(() => verifyMonth(result), [result]);
  return (
    <Alert tone={VERDICT_TONE[verification.verdict]} title={`${verification.verdict}: ${t(VERDICT_KEY[verification.verdict])}`}>
      <p>{verification.generated ? t('simrides.cal.verdict.generated') : t('simrides.cal.verdict.notGenerated')}</p>
      <ul className="mt-2 grid grid-cols-1 gap-1">
        {verification.checks.map(c => (
          <li key={c.code}>
            <span className="font-medium text-fg">{t(OUTCOME_KEY[c.outcome])}</span> {t(CHECK_KEY[c.code])}: {c.detail}
          </li>
        ))}
      </ul>
    </Alert>
  );
}

function RepositioningBlock({ result }: { result: FullMonthResult }) {
  const { t } = useTranslation();
  const r = result.repositioningSummary;
  const share = r.withRoute === 0 ? 0 : (100 * r.preferredWindow) / r.withRoute;
  return (
    <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
      <KpiCard label={t('simrides.cal.legs.count')} value={String(r.legs)} caption={t('simrides.cal.legs.internal')} />
      <KpiCard label={t('simrides.cal.legs.preferred')} value={`${formatNumber(share, 1)} %`}
        caption={t('simrides.cal.legs.preferredOf', { count: r.preferredWindow, total: r.withRoute })} />
      <KpiCard label={t('simrides.cal.legs.km')} value={formatNumber(r.roadKm, 1)} />
      <KpiCard label={t('simrides.cal.legs.longest')} value={r.longestSeconds === null ? '—' : formatNumber(r.longestSeconds / 60, 1)}
        caption={t('simrides.cal.legs.minutes')} />
    </div>
  );
}

export function CalendarResult({ result, onDownload, onDownloadOperational, onDownloadClosing, onDownloadZip }: Props) {
  const { t } = useTranslation();
  const { counts } = result.revenue;
  const km = result.days.reduce((sum, d) => sum + d.km, 0);
  const decisions = decisionCounts(result);
  const broken = result.violations.length > 0;
  const realInBook = useMemo(() => bookRealTrips(result).length, [result]);
  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center gap-3">
          <CardTitle>{t('simrides.cal.result.title')}</CardTitle>
          <SimulatedBadge />
        </div>
        <CardDescription>{t('simrides.cal.result.note')}</CardDescription>
      </CardHeader>
      <CardContent className="grid grid-cols-1 gap-4">
        {broken ? (
          <Alert tone="critical" title={t('simrides.cal.result.violations', { count: result.violations.length })}>
            <ul className="grid grid-cols-1 gap-1">{result.violations.map(v => <li key={v}>{v}</li>)}</ul>
          </Alert>
        ) : null}
        <VerificationBlock result={result} />
        <NoteObligationsPanel result={result} />
        <NoteRidesNotPlaced result={result} />
        <FinancialBlock result={result} />
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          <KpiCard label={t('simrides.cal.result.days')} value={String(result.days.length)}
            caption={t('simrides.cal.result.zeroDays', { count: result.days.filter(d => d.zeroRideDay).length })} />
          <KpiCard label={t('simrides.cal.result.rides')} value={String(counts.completed + counts.cancelled)} />
          {realInBook > 0 ? <KpiCard label={t('simrides.cal.result.realTrips')} value={String(realInBook)} /> : null}
          <KpiCard label={t('simrides.cal.result.completed')} value={String(counts.completed)} />
          <KpiCard label={t('simrides.cal.result.cancelled')} value={String(counts.cancelled)}
            caption={t('simrides.cal.result.cancellationFees', { amount: formatEuroCents(result.revenue.cancelledFeeCents) })} />
          <KpiCard label={t('simrides.cal.result.fares')} value={formatEuroCents(result.revenue.fareCents)} />
          <KpiCard label={t('simrides.cal.result.tips')} value={formatEuroCents(result.revenue.tipCents)} />
          <KpiCard label={t('simrides.cal.result.km')} value={formatNumber(km, 1)} />
        </div>
        <TariffLine record={result.provenance.fareTariff} />
        <RoutingSummary measured={result.provenance.travel.measured} source={result.provenance.travel.source}
          routing={result.provenance.routing} summary={result.routeSummary} />
        <RepositioningBlock result={result} />
        <div className="grid grid-cols-3 gap-3">
          <KpiCard label={t('simrides.cal.result.accepted')} value={String(decisions.accepted)} />
          <KpiCard label={t('simrides.cal.result.review')} value={String(decisions.review)} />
          <KpiCard label={t('simrides.cal.result.excluded')} value={String(decisions.excluded)} />
        </div>
        <p className="text-sm text-fg-muted">{t('simrides.cal.result.downloadBookHintPlain')}</p>
        {realInBook > 0 ? <p className="text-sm text-fg-muted">{t('simrides.cal.result.downloadBookHintRealRows')}</p> : null}
        <p className="text-sm text-fg-muted">{t('simrides.cal.result.downloadZipAllHintReal')}</p>
        <div className="flex flex-wrap gap-3">
          <Button onClick={onDownload} disabled={broken}>
            <Download aria-hidden /> {t('simrides.cal.result.downloadBook')}
          </Button>
          <Button variant="secondary" onClick={onDownloadOperational} disabled={broken}>
            <Download aria-hidden /> {t('simrides.cal.result.downloadSupport')}
          </Button>
          <Button variant="secondary" onClick={onDownloadClosing} disabled={broken}>
            <Download aria-hidden /> {t('simrides.cal.result.downloadClosing')}
          </Button>
          <Button variant="secondary" onClick={onDownloadZip} disabled={broken}>
            <Download aria-hidden /> {t('simrides.cal.result.downloadZipAll')}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
